package Nabovarme::Push;

use strict;
use warnings;
use utf8;
use LWP::UserAgent;
use JSON qw(encode_json);
use MIME::Base64 qw(encode_base64url decode_base64url);
use Crypt::JWT qw(encode_jwt);
use Crypt::PK::ECC;
use Crypt::PRNG qw(random_bytes);
use Crypt::Digest::SHA256 qw(sha256);
use Crypt::Mac::HMAC qw(hmac);
use Crypt::AuthEnc::GCM;
use URI;
use URI::Escape;
use Nabovarme::Db;
use Nabovarme::Number::Phone;

my %VALID_URGENCY = map { $_ => 1 } qw(very-low low normal high);

sub normalize_urgency {
	my ($raw) = @_;
	return 'high' unless defined $raw;
	my $val = lc($raw);
	$val =~ s/^\s+|\s+$//g;
	return $VALID_URGENCY{$val} ? $val : 'high';
}

# Parse raw down_message / up_message into clean push body and extracted URLs
sub format_push_message {
	my ($raw) = @_;
	my $text = defined $raw ? $raw : '';

	$text =~ s/↵+/ /g;
	$text =~ s/[\r\n]+/ /g;

	my ($snooze_url) = $text =~ m{(https?://\S*snooze\.html\S*)}i;
	if (defined $snooze_url) {
		$snooze_url =~ s/[>\)\]]+$//;
	}

	my ($detail_url) = $text =~ m{(https?://\S*(?:alarms_detail\.epl|alarms_detail\.html|detail\.epl)\S*)}i;
	if (defined $detail_url) {
		$detail_url =~ s/[>\)\]]+$//;
	}

	# Remove "Snooze <url>" / "Snooze url" and the URLs themselves
	$text =~ s/\s*\bSnooze\s*<?https?:\/\/\S*snooze\.html\S*>?//gi;
	$text =~ s/\s*<?https?:\/\/\S*snooze\.html\S*>?//gi;
	$text =~ s/\s*\(\s*<?https?:\/\/\S*(?:alarms_detail\.epl|alarms_detail\.html|detail\.epl)\S*>?\s*\)//gi;
	$text =~ s/\s*<?https?:\/\/\S*(?:alarms_detail\.epl|alarms_detail\.html|detail\.epl)\S*>?//gi;

	# Clean up empty brackets/parens, stray closing parens after stripped URLs, and extra whitespace
	$text =~ s/\(\s*\)//g;
	$text =~ s/<\s*>//g;
	$text =~ s/(\S)\s+\)/$1/g;
	$text =~ s/\s+([.,;:!?])/$1/g;
	$text =~ s/\s{2,}/ /g;
	$text =~ s/^\s+|\s+$//g;

	return (
		body       => $text,
		detail_url => $detail_url,
		snooze_url => $snooze_url,
	);
}

# Helper for callers sending an alarm state change (down_message / up_message)
sub build_alarm_push_payload {
	my ($class, %args) = @_;

	my $is_up      = $args{is_up} ? 1 : 0;
	my $raw_msg    = $is_up ? $args{up_message} : $args{down_message};
	my %parsed     = format_push_message($raw_msg);
	my $alarm_id   = $args{alarm_id};
	my $serial     = $args{serial};
	my $key        = $args{snooze_auth_key};
	my $repeat_sec = $args{repeat} || 0;

	my $title = $args{title} || ($is_up ? 'MeterLogger Recovered' : 'MeterLogger Alert');
	my $url   = $args{url} || $parsed{detail_url};

	unless ($url) {
		$url = '/notifications.html';
		my @q;
		push @q, 'alarm_id=' . uri_escape($alarm_id) if defined $alarm_id && $alarm_id ne '';
		push @q, 'key=' . uri_escape($key)           if defined $key && $key ne '';
		$url .= '?' . join('&', @q) if @q;
	}

	my @actions;
	if ($parsed{detail_url}) {
		push @actions, { action => 'view', title => 'Details', url => $parsed{detail_url} };
	}
	if (!$is_up && $repeat_sec > 0 && $parsed{snooze_url}) {
		push @actions, { action => 'snooze', title => 'Snooze', url => $parsed{snooze_url} };
	}

	my %payload = (
		title    => $title,
		body     => $parsed{body},
		url      => $url,
		tag      => $args{tag} || ($serial ? "meter-$serial" : 'meter-alarm-default'),
		renotify => $args{renotify} // ($is_up ? JSON::false : JSON::true),
		urgency  => $args{urgency}  || ($is_up ? 'normal' : 'high'),
	);

	$payload{alarm_id} = "$alarm_id" if defined $alarm_id && $alarm_id ne '';
	$payload{actions}  = \@actions  if @actions;

	return \%payload;
}

# Sets or replaces a query parameter on relative or absolute URLs while preserving fragments.
# Uses URI->query_form so duplicate keys (like an existing id=...) are collapsed and updated.
sub _append_query_param {
	my ($url, $key, $val) = @_;
	return $url unless defined $url && $url ne '' && defined $key && defined $val;

	my $uri = eval { URI->new($url) };
	return $url unless $uri;

	my @pairs = $uri->query_form;
	my @filtered;
	for (my $i = 0; $i < @pairs; $i += 2) {
		my $k = $pairs[$i];
		next if defined $k && $k eq $key;
		push @filtered, $k, (defined $pairs[$i + 1] ? $pairs[$i + 1] : '');
	}
	push @filtered, $key, "$val";
	$uri->query_form(\@filtered);

	return $uri->as_string;
}

sub _normalize_notifications_url {
	my ($url, $msg_id) = @_;
	return $url unless defined $url && $url ne '' && defined $msg_id && $msg_id ne '';
	return $url unless $url =~ m{^(?:https?://[^/]+)?/?notifications\.html(?:\?|$)};

	my $normalized = ($url =~ m{^(?:https?://|/)}) ? $url : '/' . $url;
	return _append_query_param($normalized, 'id', $msg_id);
}

# send_notification_to_phone
sub send_notification_to_phone {
	my ($class, $phone, $payload_args) = @_;

	unless ($payload_args && ref($payload_args) eq 'HASH') {
		warn "[Nabovarme::Push Error] Invalid arguments. Expected a HashRef for notification payload.\n";
		return 0;
	}

	# Normalize and compact phone number to match database storage format
	if ($phone) {
		my $phone_obj = Nabovarme::Number::Phone->new($phone);
		if ($phone_obj && $phone_obj->is_valid) {
			$phone = $phone_obj->compact;
		}
	}

	my %payload_data = %$payload_args;
	my $alarm_id = $payload_data{alarm_id};
	my $urgency  = normalize_urgency(delete $payload_data{urgency});

	# Parse raw message if caller passed down_message/up_message instead of pre-formatted body
	if (!exists $payload_data{body} || $payload_data{body} eq '') {
		my $raw_msg = delete $payload_data{down_message};
		$raw_msg = delete $payload_data{up_message} unless defined $raw_msg;
		if (defined $raw_msg) {
			my %parsed = format_push_message($raw_msg);
			$payload_data{body} = $parsed{body};
			$payload_data{url}  ||= $parsed{detail_url} if $parsed{detail_url};
		}
	} else {
		delete $payload_data{down_message};
		delete $payload_data{up_message};
	}

	# Keep alarm_id in payload_data so the Service Worker receives it in options.data
	if (defined $alarm_id && $alarm_id ne '') {
		$payload_data{alarm_id} = "$alarm_id";
	} else {
		delete $payload_data{alarm_id};
	}

	# Provide safe defaults for minimum required fields
	$payload_data{title} ||= 'Notification';
	$payload_data{body}  ||= '';
	$payload_data{url}   ||= '/';

	# Enforce the Web Push strict 2-action limit if actions are provided
	if ($payload_data{actions} && ref($payload_data{actions}) eq 'ARRAY') {
		my @valid_actions = splice(@{$payload_data{actions}}, 0, 2);
		$payload_data{actions} = \@valid_actions;
	}

	my $vapid_public  = $ENV{VAPID_PUBLIC_KEY}  || '';
	my $vapid_private = $ENV{VAPID_PRIVATE_KEY} || '';
	my $vapid_subject = $ENV{VAPID_SUBJECT}     || 'mailto:admin@nabovarme.dk';

	unless ($vapid_public && $vapid_private) {
		warn "[Nabovarme::Push Error] VAPID keys not configured in environment\n";
		return 0;
	}

	my $pk = eval {
		my $ecc = Crypt::PK::ECC->new();
		$ecc->import_key_raw(decode_base64url($vapid_private), 'secp256r1');
		$ecc;
	};

	unless ($pk) {
		warn "[Nabovarme::Push Error] Invalid VAPID private key encoding: $@\n";
		return 0;
	}

	my $dbh = Nabovarme::Db->my_connect;
	unless ($dbh) {
		warn "[Nabovarme::Push Error] Could not connect to database\n";
		return 0;
	}

	# Query by compacted phone instead of serial
	my $sth = $dbh->prepare("SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE phone = ?");
	$sth->execute($phone);
	my @subs;
	while (my $row = $sth->fetchrow_hashref) {
		push @subs, $row;
	}
	return 0 unless @subs;

	# 1. Pre-insert push_messages row so pm.id can be embedded in the first push payload URL
	my $msg_id;
	my $now = time();
	if ($phone) {
		eval {
			$dbh->do(qq[
				INSERT INTO push_messages (phone, alarm_id, title, message, url, devices_reached, unix_time)
				VALUES (?, ?, ?, ?, ?, 0, ?)
			], undef,
				$phone,
				$alarm_id,
				$payload_data{title},
				$payload_data{body},
				$payload_data{url},
				$now
			);

			$msg_id = $dbh->last_insert_id(undef, undef, 'push_messages', 'id');
			if (!defined $msg_id || $msg_id eq '') {
				($msg_id) = $dbh->selectrow_array('SELECT LAST_INSERT_ID()');
			}
		};
		if ($@) {
			warn "[Nabovarme::Push Error] Could not pre-insert push message into push_messages: $@\n";
		}
	}

	if (defined $msg_id && $msg_id ne '') {
		$payload_data{notification_id} = "$msg_id";
		$payload_data{url} = _normalize_notifications_url($payload_data{url}, $msg_id);

		if ($payload_data{actions} && ref($payload_data{actions}) eq 'ARRAY') {
			my @updated_actions;
			for my $act (@{$payload_data{actions}}) {
				next unless ref($act) eq 'HASH';
				my %act_copy = %$act;
				if (defined $act_copy{url}) {
					$act_copy{url} = _normalize_notifications_url($act_copy{url}, $msg_id);
				}
				push @updated_actions, \%act_copy;
			}
			$payload_data{actions} = \@updated_actions;
		}

		if ($phone) {
			eval {
				$dbh->do(
					q[UPDATE push_messages SET url = ? WHERE id = ?],
					undef, $payload_data{url}, $msg_id
				);
			};
		}
	}

	my $ua = LWP::UserAgent->new(timeout => 10);
	my $payload_json = encode_json(\%payload_data);
	my $sent_count = 0;

	for my $row (@subs) {
		my $endpoint = $row->{endpoint} || '';
		my $uri = URI->new($endpoint);
		my $scheme = $uri->scheme;
		my $host   = $uri->host;

		unless ($scheme && $host) {
			warn sprintf("[Nabovarme::Push Error] Invalid endpoint URI for subscription ID %s\n", $row->{id});
			next;
		}

		my $origin = $scheme . '://' . $host;

		# 2. Generate RFC 8292 compliant VAPID JWT signature
		my $claims = {
			aud => $origin,
			sub => $vapid_subject,
			exp => time() + 86400,
		};

		my $jwt = eval {
			encode_jwt(
				payload => $claims,
				key     => $pk,
				alg     => 'ES256'
			);
		};

		if ($@ || !$jwt) {
			warn "[Nabovarme::Push Error] JWT signing failed: $@\n";
			next;
		}

		# 3. Encrypt Payload via ECE (RFC 8188 / RFC 8291)
		my $encrypted_body = eval {
			encrypt_payload($payload_json, $row->{p256dh}, $row->{auth});
		};

		if ($@ || !$encrypted_body) {
			warn "[Nabovarme::Push Error] Payload encryption failed for ID $row->{id}: $@\n";
			next;
		}

		# 4. Build HTTP POST Request
		my $req = HTTP::Request->new('POST', $endpoint);
		$req->header('Authorization'    => 'vapid t=' . $jwt . ', k=' . $vapid_public);
		$req->header('TTL'              => '86400');
		$req->header('Urgency'          => $urgency);
		$req->header('Content-Encoding' => 'aes128gcm');
		$req->header('Content-Type'     => 'application/octet-stream');
		$req->content($encrypted_body);

		# 5. Dispatch Request
		my $res = $ua->request($req);

		if ($res->is_success || $res->code == 201 || $res->code == 202) {
			$sent_count++;
		} else {
			my $code = $res->code;
			# Prune dead subscriptions on 404 (Not Found), 410 (Gone), 401 (Unauthorized), or 403 (Forbidden/Revoked)
			if ($code == 404 || $code == 410 || $code == 401 || $code == 403) {
				warn sprintf("[Nabovarme::Push Prune] Subscription ID %s expired/revoked (HTTP %s), removing.\n", $row->{id}, $code);
				$dbh->do("DELETE FROM push_subscriptions WHERE id = ?", undef, $row->{id});
			} else {
				warn sprintf("[Nabovarme::Push Error] Push failed to ID %s (HTTP %s): %s\n",
					$row->{id}, $code, $res->status_line);
			}
		}
	}

	# 6. Finalize push_messages row (update devices_reached or remove if undelivered)
	if (defined $msg_id && $msg_id ne '') {
		eval {
			if ($sent_count > 0) {
				$dbh->do(
					q[UPDATE push_messages SET devices_reached = ? WHERE id = ?],
					undef, $sent_count, $msg_id
				);
			} else {
				$dbh->do(q[DELETE FROM push_messages WHERE id = ?], undef, $msg_id);
			}
		};
		if ($@) {
			warn "[Nabovarme::Push Error] Could not finalize push_messages row $msg_id: $@\n";
		}
	}

	return $sent_count;
}

# Helper: RFC 8188 / RFC 8291 AES-128-GCM ECE Payload Encryption
sub encrypt_payload {
	my ($plaintext, $user_p256dh_b64, $user_auth_b64) = @_;

	my $user_p256dh = decode_base64url($user_p256dh_b64);
	my $user_auth   = decode_base64url($user_auth_b64);

	# Ephemeral EC Key Pair Generation
	my $ephemeral_pk = Crypt::PK::ECC->new();
	$ephemeral_pk->generate_key('secp256r1');
	my $ephemeral_pub = $ephemeral_pk->export_key_raw('public');

	# User EC Key Import
	my $user_pk = Crypt::PK::ECC->new();
	$user_pk->import_key_raw($user_p256dh, 'secp256r1');

	# Shared ECDH Secret calculation
	my $shared_secret = $ephemeral_pk->shared_secret($user_pk);

	# Salt Generation (16 bytes)
	my $salt = random_bytes(16);

	# HKDF Info Key Derivation (RFC 8291)
	my $key_info  = "WebPush: info\0" . $user_p256dh . $ephemeral_pub;
	my $ikm       = hkdf_sha256($shared_secret, $user_auth, $key_info, 32);

	my $content_encryption_key = hkdf_sha256($ikm, $salt, "Content-Encoding: aes128gcm\0", 16);
	my $nonce                  = hkdf_sha256($ikm, $salt, "Content-Encoding: nonce\0", 12);

	# Record Body Construction (Padding delimiter 0x02)
	my $record = $plaintext . "\x02";

	# AES-128-GCM Encryption using CryptX API
	my $ae = Crypt::AuthEnc::GCM->new('AES', $content_encryption_key);
	$ae->iv_add($nonce);
	$ae->adata_add(''); # Required to transition GCM state machine before encrypt_add
	my $ciphertext = $ae->encrypt_add($record);
	my $tag        = $ae->encrypt_done();

	# Assemble RFC 8188 Header (Salt + Record Size + Ephemeral Key Length + Ephemeral Key + Ciphertext + Tag)
	my $rs = pack('N', 4096);
	my $idlen = pack('C', length($ephemeral_pub));

	return $salt . $rs . $idlen . $ephemeral_pub . $ciphertext . $tag;
}

# HKDF-SHA256 Helper Function
sub hkdf_sha256 {
	my ($ikm, $salt, $info, $length) = @_;
	my $prk = hmac('SHA256', $salt, $ikm);
	my $t = hmac('SHA256', $prk, $info . "\x01");
	return substr($t, 0, $length);
}

1;
