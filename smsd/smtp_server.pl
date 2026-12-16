#!/usr/bin/perl -w

use strict;
use warnings;
use utf8;
use open qw(:std :utf8);

use Carp;
use Encode qw(encode decode is_utf8);
use Email::Simple;
use Email::MIME;

use Redis;
use File::Basename;

use Net::Server::Mail::SMTP;
use IO::Socket::INET;
use Net::SMTP;

use LWP::UserAgent;
use HTTP::Cookies;
use JSON qw(encode_json decode_json);
use File::Path qw(make_path);
use File::Spec;
use Time::HiRes qw(sleep);
use Time::Local qw(timelocal);
use threads;
use threads::shared;

use Data::Dumper;

use Nabovarme::Db;
use Nabovarme::Utils;
use Nabovarme::Number::Phone;

use constant USER             => 'smsd';
use constant GROUP            => 'smsd';

use constant REDIS_BUSY_KEY   => 'sms:busy';
use constant REDIS_SESSION_KEY   => 'sms:qsess';

$| = 1;  # autoflush STDOUT

# Also flush STDERR
select STDERR;
$| = 1;
select STDOUT;

$Data::Dumper::Useqq = 0;
$Data::Dumper::Terse = 1;
$Data::Dumper::Quotekeys = 0;

# Get the script basename
my $script_name = basename($0, ".pl");

# --- Connect to database ---
my $dbh = Nabovarme::Db->my_connect;
log_die("DB connection failed", {-no_script_name => 1}) unless $dbh;
log_info("Connected to DB for SMS logging", {-no_script_name => 1});

# --- Connect to redis server
my $redis_host = $ENV{'REDIS_HOST'}
	or die "ERROR: REDIS_HOST environment variable not set";

my $redis_port = $ENV{'REDIS_PORT'}
	or die "ERROR: REDIS_PORT environment variable not set";

my $redis = Redis->new(
	server => "$redis_host:$redis_port",
);

my $redis_busy_key_expire_time = 300;

# --- Dry run mode ---
my $dry_run = ($ENV{SMSD_DRY_RUN} || '') =~ /^(1|true|yes)$/i;

# --- Read configuration from environment ---
my $router    = $ENV{RUT901_ROUTER_IP}   or log_die("Missing RUT901_ROUTER_IP env variable", {-no_script_name => 1, -custom_tag => 'SMS' });
my $username  = $ENV{RUT901_ROUTER_USER} or log_die("Missing RUT901_ROUTER_USER env variable", {-no_script_name => 1, -custom_tag => 'SMS' });
my $password  = $ENV{RUT901_ROUTER_PASS} || "";

# --- SMTP configuration from environment ---
my $smtp_host  = $ENV{SMTP_HOST}     or log_die("Missing SMTP_HOST env variable", {-no_script_name => 1, -custom_tag => 'SMTP' });
my $smtp_port  = $ENV{SMTP_PORT}     || 587;
my $smtp_user  = $ENV{SMTP_USER}     || '';
my $smtp_pass  = $ENV{SMTP_PASSWORD} || '';
my $from_email = $ENV{FROM_EMAIL}    or log_die("Missing FROM_EMAIL env variable", {-no_script_name => 1, -custom_tag => 'SMTP' });
my $to_email   = $ENV{TO_EMAIL}      or log_die("Missing TO_EMAIL env variable", {-no_script_name => 1, -custom_tag => 'SMTP' });

my @to_list = split /[\s,]+/, $to_email;

my $sent_sms_ttl = 3600;	# 1 hour

my $current_ua;				# current LWP::UserAgent

# --- Handle Docker / SIGTERM / Ctrl+C ---
$SIG{INT}  = \&cleanup_and_exit;
$SIG{TERM} = \&cleanup_and_exit;

sub cleanup_and_exit {
	log_info("Caught termination signal, attempting logout...", {-no_script_name => 1, -custom_tag => 'EXIT' });

	my $qsess = $redis->get(REDIS_SESSION_KEY);

	if ($qsess && $current_ua) {
		eval {
			my $logout_resp = $current_ua->post(
				"https://$router/logout",
				Authorization => "Bearer $qsess"
			);

			log_info($logout_resp->is_success ? "Logout successful" : "Logout failed: " . $logout_resp->status_line,
				{-no_script_name => 1, -custom_tag => 'EXIT' });
		};

		if ($@) {
			log_warn("Logout during signal handling failed: $@", {-no_script_name => 1, -custom_tag => 'EXIT' });
		}
	}

	# Clear Redis session state
	$redis->del(REDIS_SESSION_KEY);

	# Unlock SMS busy flag (Redis replacement)
	$redis->del(REDIS_BUSY_KEY);

	exit 0;
}

# --- Initialize HTTP client ---
sub make_ua {
	my $ua = LWP::UserAgent->new(
		agent   => "Mozilla/5.0",
		timeout => 30,
		ssl_opts => {
			verify_hostname => 0,   # ignore self-signed certificate host mismatch
			SSL_verify_mode => 0x00 # do not verify SSL certificates
		}
	);

	return $ua;
}

sub parse_sms_date_to_epoch {
	my ($date_str) = @_;
	return undef unless defined $date_str && $date_str ne '';

	if ($date_str =~ /^\s*(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):(\d{2})\s*$/) {
		my ($year, $mon, $mday, $hour, $min, $sec) = ($1, $2, $3, $4, $5, $6);
		my $epoch = eval { timelocal($sec, $min, $hour, $mday, $mon - 1, $year) };
		return $epoch if defined $epoch && !$@;
	}

	return undef;
}

# --- Save SMS to db ---
sub log_sms_to_db {
	my ($direction, $phone, $message, $raw_date) = @_;
	$phone   ||= '';
	$message ||= '';

	return unless $direction;  # 'sent' or 'received'

	my $dbh_local = Nabovarme::Db->my_connect;
	unless ($dbh_local) {
		log_warn("Failed log_sms_to_db for $phone, direction: $direction, error=no DB handle",
			{-no_script_name => 1, -custom_tag => 'SMS'});
		return;
	}

	if ($phone) {
		my $phone_obj = Nabovarme::Number::Phone->new($phone);
		if ($phone_obj && $phone_obj->is_valid) {
			$phone = $phone_obj->compact || $phone;
		}
	}

	my $ts = ($direction eq 'received')
		? (parse_sms_date_to_epoch($raw_date) // time())
		: time();

	eval {
		my $sth = $dbh_local->prepare(
			"INSERT INTO sms_messages (direction, phone, message, unix_time)
			 VALUES (?, ?, ?, ?)"
		);
		$sth->execute($direction, $phone, $message, $ts);
		log_info("log_sms_to_db called for $phone, direction: $direction", {-no_script_name => 1, -custom_tag => 'SMS'});
	};
	if ($@) {
		log_warn("Failed log_sms_to_db for $phone, direction: $direction, error=$@", {-no_script_name => 1, -custom_tag => 'SMS'});
	}
}

# --- Send SMS via RUT901 API ---
sub send_sms {
	my ($phone, $message) = @_;

	# Lock other SMS actions with Redis-based lock
	while (!$redis->set(REDIS_BUSY_KEY, 1, "NX", "EX", $redis_busy_key_expire_time)) {
		sleep(1);
	}

	unless ($phone && $message) {
		$redis->del(REDIS_BUSY_KEY);
		log_die("Missing phone or message", {-no_script_name => 1, -custom_tag => 'SMS OUT' });
	}

	if ($dry_run) {
		log_info("DRY RUN: send_sms called for $phone with message: $message", {-no_script_name => 1, -custom_tag => 'SMS OUT'});

		# Log to DB
		log_sms_to_db(
			'sent',
			$phone,
			$message
		);

		$redis->del(REDIS_BUSY_KEY);

		sleep(20);
		return 1;
	}

	my $ua = make_ua();

	# --- Login to RUT901 ---
	my $success = 0;
	eval {
		log_info("Logging in as $username", {-no_script_name => 1, -custom_tag => 'SMS OUT' });

		my $login_resp = $ua->post(
			"https://$router/api/login",
			Content_Type => "application/json",
			Content      => encode_json({ username => $username, password => $password })
		);

		unless ($login_resp->is_success) {
			my $resp_content = $login_resp->decoded_content // '';
			log_warn("❌ Login HTTP failed: " . $login_resp->status_line . " | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS OUT'});

			$redis->del(REDIS_BUSY_KEY);
			log_die("Login failed", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
		}

		# --- Extract token ---
		my $login_data = decode_json($login_resp->decoded_content);
		my $token = $login_data->{data}->{token}
			or log_die("No token returned from RUT901", {-no_script_name => 1, -custom_tag => 'SMS OUT' });

		# Track global session for signal handling
		$redis->set(REDIS_SESSION_KEY, $token);

		$current_ua = $ua;

		# --- Prepare SMS payload ---
		my $payload = {
			data => {
				number  => ($phone =~ /^\+/ ? $phone : '+' . $phone),
				message => $message,
				modem   => "1-1"
			}
		};

		# --- Send SMS ---
		log_info("Sending SMS to $phone", {-no_script_name => 1, -custom_tag => 'SMS OUT' });

		my $sms_resp = $ua->post(
			"https://$router/api/messages/actions/send",
			Content_Type  => "application/json",
			Authorization => "Bearer $token",
			Content       => encode_json($payload)
		);

		# --- Check response ---
		if ($sms_resp->is_success) {

			my $resp_json = decode_json($sms_resp->decoded_content);

			if ($resp_json->{success}) {
				# --- Log success to DB ---
				log_sms_to_db('sent', $phone, $message);

				log_info("✔ SMS to $phone sent successfully", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
				$success = 1;
			} else {
				# --- API-level failure ---
				my $error_msg = $resp_json->{errors}[0]{error} // 'Unknown error';
				log_warn("❌ SMS to $phone failed: $error_msg", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
			}

		} else {
			# --- HTTP-level failure ---
			my $http_error = $sms_resp->status_line;
			my $resp_content = $sms_resp->decoded_content // '';
			log_warn("❌ HTTP request failed for SMS to $phone: $http_error | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS OUT'});
		}

		# --- Logout ---
		log_info("Logging out session $token", {-no_script_name => 1, -custom_tag => 'SMS OUT' });

		my $logout_resp = $ua->post(
			"https://$router/logout",
			Authorization => "Bearer $token"
		);

		unless ($logout_resp->is_success) {
			my $resp_content = $logout_resp->decoded_content // '';
			log_warn("Logout failed: " . $logout_resp->status_line . " | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS OUT'});
		} else {
			log_info("Logout successful", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
		}
	};

	if ($@) {
		log_warn("Error in send_sms: $@", {-no_script_name => 1, -custom_tag => 'SMS OUT' });
	}

	# Clear global session after proper logout
	$redis->del(REDIS_SESSION_KEY);

	# Unlock SMS
	$redis->del(REDIS_BUSY_KEY);

	return $success;
}

# --- Read SMS periodically ---
sub read_sms {
	# Redis-based lock
	while (!$redis->set(REDIS_BUSY_KEY, 1, "NX", "EX", $redis_busy_key_expire_time)) {
		sleep(1);
	}

	my $ua = make_ua();

	my $sms_list;

	eval {
		# --- Login ---
		log_info("Logging in for SMS read", {-no_script_name => 1, -custom_tag => 'SMS IN' });

		my $login_resp = $ua->post(
			"https://$router/api/login",
			Content_Type => "application/json",
			Content      => encode_json({ username => $username, password => $password })
		);

		my $login_data;

		if ($login_resp->is_success) {
			$login_data = decode_json($login_resp->decoded_content);

			# --- Check API-level login success ---
			unless ($login_data->{success}) {
				my $err = $login_data->{errors}[0]{error} // 'Unknown login error';
				log_warn("Login API error: $err", {-no_script_name => 1, -custom_tag => 'SMS IN'});

				$redis->del(REDIS_BUSY_KEY);
				die "Login API failed: $err";
			}
		} else {
			my $resp_content = $login_resp->decoded_content // '';
			log_warn("❌ SMS read login HTTP failed: " . $login_resp->status_line . " | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS IN'});

			$redis->del(REDIS_BUSY_KEY);
			die "SMS read login HTTP failed: " . $login_resp->status_line;
		}

		# --- Extract token ---
		my $token = $login_data->{data}->{token}
			or die "No token returned from login";

		# Store session in Redis
		$redis->set(REDIS_SESSION_KEY, $token);

		$current_ua = $ua;

		# --- Fetch inbox ---
		log_info("Fetching inbox messages", {-no_script_name => 1, -custom_tag => 'SMS IN' });

		my $resp = $ua->get(
			"https://$router/api/messages/status",
			Authorization => "Bearer $token"
		);

		unless ($resp->is_success) {
			my $resp_content = $resp->decoded_content // '';
			log_warn("❌ SMS read HTTP failed: " . $resp->status_line . " | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS IN'});

			die "SMS read HTTP failed: " . $resp->status_line;
		}

		my $sms_list_json = decode_json($resp->decoded_content);
		$sms_list = $sms_list_json->{data} || [];

		log_info("Received " . scalar(@$sms_list) . " messages",
			{-no_script_name => 1, -custom_tag => 'SMS IN' });

		for my $msg (@$sms_list) {

			my $phone    = $msg->{sender}   || '';
			my $date     = $msg->{date}     || '';
			my $id       = $msg->{id};
			my $modem_id = $msg->{modem_id};
			my $message  = $msg->{message}  || '';

			log_info("Processing message ID=$id", {-no_script_name => 1, -custom_tag => 'SMS IN' });
			log_info("\tFrom: $phone", {-no_script_name => 1, -custom_tag => 'SMS IN' });
			log_info("\tDate: $date", {-no_script_name => 1, -custom_tag => 'SMS IN' });
			log_info("\tMessage: $message", {-no_script_name => 1, -custom_tag => 'SMS IN' });

			unless (defined $id && defined $modem_id) {
				log_warn("Skipping delete: missing sms_id or modem_id (id=$id, modem_id=$modem_id)",
					{-no_script_name => 1, -custom_tag => 'SMS IN'});
				next;
			}

			# --- Delete message ---
			my $del_payload = {
				data => {
					modem_id => $modem_id,
					sms_id   => [ "$id" ],
				}
			};

			my $del_resp = $ua->post(
				"https://$router/api/messages/actions/remove_messages",
				Content_Type  => "application/json",
				Authorization => "Bearer $token",
				Content       => encode_json($del_payload)
			);

			if ($del_resp->is_success) {
				log_info("Deleted message ID=$id successfully",
					{-no_script_name => 1, -custom_tag => 'SMS IN'});
			} else {
				my $resp_content = $del_resp->decoded_content // '';
				log_warn("❌ DELETE FAILED for SMS ID=$id from $phone: "
					. $del_resp->status_line
					. " | Content: $resp_content",
					{-no_script_name => 1, -custom_tag => 'SMS IN'});

				next;
			}

			# --- Log received message to DB ---
			log_sms_to_db(
				'received',
				$phone,
				$message,
				$date
			);

			# Forward via email
			forward_sms_email($phone, $message);
		}

		# --- Logout ---
		log_info("Logging out session $token", {-no_script_name => 1, -custom_tag => 'SMS IN' });

		my $logout_resp = $ua->post(
			"https://$router/logout",
			Authorization => "Bearer $token"
		);

		unless ($logout_resp->is_success) {
			my $resp_content = $logout_resp->decoded_content // '';
			log_warn("Logout failed: " . $logout_resp->status_line . " | Content: $resp_content",
				{-no_script_name => 1, -custom_tag => 'SMS IN'});
		} else {
			log_info("Logout successful", {-no_script_name => 1, -custom_tag => 'SMS IN'});
		}

	};

	if ($@) {
		log_warn("Error in read_sms: $@", {-no_script_name => 1, -custom_tag => 'SMS IN' });
	}

	# Cleanup local UA (preserved original behavior)
	$current_ua = undef;

	# Clear Redis session
	$redis->del(REDIS_SESSION_KEY);

	# Unlock SMS (Redis)
	$redis->del(REDIS_BUSY_KEY);

	return $sms_list;
}

# --- Forward SMS via email ---
sub forward_sms_email {
	my ($phone, $message) = @_;

	eval {
		# Normalize line endings to CRLF for SMTP compliance
		$message =~ s/\r?\n/\r\n/g;

		# Encode UTF-8 flagged string to bytes
		my $utf8_text = encode('UTF-8', $message);
		unless (defined $utf8_text) {
			log_warn("UTF-8 encode failed", {-no_script_name => 1, -custom_tag => 'SMTP' });
			return;
		}

		# Create proper Email::MIME object
		my $email = Email::MIME->create(
			header_str => [
				From    => $smtp_user || $from_email,
				To      => join(", ", @to_list),
				Subject => "SMS from $phone",
			],
			attributes => { encoding => 'quoted-printable', charset => 'UTF-8' },
			body       => $utf8_text,
		);
		unless ($email) {
			log_warn("Failed to create Email::MIME object", {-no_script_name => 1, -custom_tag => 'SMTP' });
			return;
		}

		# Loop over each recipient and send individually
		foreach my $recipient (@to_list) {

			# Connect to SMTP server
			my $smtp = Net::SMTP->new(
				$smtp_host,
				Port            => $smtp_port,
				Timeout         => 20,
				Debug           => 0,
				SSL_verify_mode => 0,
			);

			unless ($smtp) {
				log_warn("SMTP connect failed for $recipient", {-no_script_name => 1, -custom_tag => 'SMTP' });
				next;
			}

			# Start TLS if using port 587
			eval { $smtp->starttls() } if $smtp_port == 587;

			# Authenticate if credentials provided
			if ($smtp_user && $smtp_pass) {
				unless ($smtp->auth($smtp_user, $smtp_pass)) {
					log_warn("SMTP auth failed for $recipient", {-no_script_name => 1, -custom_tag => 'SMTP' });
					$smtp->quit;
					next;
				}
			} else {
				log_warn("SMTP credentials not provided, skipping auth", {-no_script_name => 1, -custom_tag => 'SMTP' });
			}

			# Set sender and recipient
			unless ($smtp->mail($smtp_user || $from_email)) {
				log_warn("SMTP MAIL FROM failed: " . ($smtp->message // 'no message'),
					{-no_script_name => 1, -custom_tag => 'SMTP'}
				);
				$smtp->quit;
				next;
			}

			unless ($smtp->to($recipient)) {
				log_warn("SMTP RCPT TO failed for $recipient: " . ($smtp->message // 'no message'),
					{-no_script_name => 1, -custom_tag => 'SMTP'}
				);
				$smtp->quit;
				next;
			}

			unless ($smtp->data()) {
				log_warn("SMTP DATA failed: " . ($smtp->message // 'no message'),
					{-no_script_name => 1, -custom_tag => 'SMTP'}
				);
				$smtp->quit;
				next;
			}

			unless ($smtp->datasend($email->as_string)) {
				log_warn("SMTP DATASEND failed: " . ($smtp->message // 'no message'),
					{-no_script_name => 1, -custom_tag => 'SMTP'}
				);
				$smtp->quit;
				next;
			}

			unless ($smtp->dataend()) {
				log_warn("SMTP DATAEND failed: " . ($smtp->message // 'no message'),
					{-no_script_name => 1, -custom_tag => 'SMTP'}
				);
				$smtp->quit;
				next;
			}

			# Close SMTP session
			$smtp->quit();

			log_info("Forwarded SMS from $phone to: $recipient",
				{-no_script_name => 1, -custom_tag => 'SMTP' }
			);
		}
	};

	log_warn("Failed to send email for SMS from $phone: $@", {-no_script_name => 1, -custom_tag => 'SMTP'})
		if $@;
}

# --- Background thread to read SMS ---
unless ($dry_run) {
	threads->create(sub {
		while (1) {
			read_sms();
			sleep(10);
		}
	})->detach();
} else {
	log_info("DRY RUN: SMS reading thread skipped", {-no_script_name => 1, -custom_tag => 'SMS IN'});
}

# --- SMTP server ---
my $socket = IO::Socket::INET->new(
	LocalPort => 25,
	Listen    => 5,
	Proto     => 'tcp',
	Reuse     => 1,
) or log_die("Unable to bind port 25: $!", {-no_script_name => 1, -custom_tag => 'SMTP' });

log_info("SMS Gateway running on port 25...", {-no_script_name => 1, -custom_tag => 'SMTP' });

# Main loop: accept SMTP clients
while (my $client = $socket->accept()) {
	log_info("Accepted connection from " . $client->peerhost . ":" . $client->peerport, {-no_script_name => 1, -custom_tag => 'SMTP' });

	my $smtp = Net::Server::Mail::SMTP->new(socket => $client);

	$smtp->set_callback(RCPT => sub {
		my ($session, $rcpt) = @_;

		# Isolate username part if full address configuration is present
		$rcpt =~ s/@.*$//;

		# Pass raw local-part into validation module to catch 00, +, or local 8-digits
		my $phone_obj = Nabovarme::Number::Phone->new($rcpt);
		if ($phone_obj && $phone_obj->is_valid) {
			# Normalize completely to compact DB configuration format (e.g. +4528490157)
			$rcpt = $phone_obj->compact;
		} else {
			# Reject phone number failed validation
			log_warn("Rejected invalid RCPT TO phone number: $rcpt", {-no_script_name => 1, -custom_tag => 'SMTP' });
		
			# Send a permanent 550 error back to the sending SMTP client
			$smtp->reply(550, "Invalid phone number format or destination country");
			return 0;
		}

		$session->{_sms_to} = $rcpt;
		log_info("RCPT TO: $rcpt", {-no_script_name => 1, -custom_tag => 'SMTP' });
		return 1;
	});

	$smtp->set_callback(DATA => sub {
		my ($session, $data) = @_;

		# Parse email with MIME decoding
		my $mime = Email::MIME->new($data);

		# Extract subject
		my $subject = $mime->header('Subject') || '';

		# Extract decoded text/plain body
		my $body;
		for my $part ($mime->parts) {
			if (($part->content_type // '') =~ m{text/plain}i) {
				$body = $part->body_str;   # Handles base64 / quoted-printable automatically
				last;
			}
		}

		$body //= $mime->body_str;  # fallback if no parts

		# Ensure both are defined scalars
		$subject ||= '';
		$body    ||= '';

		# Combine subject + body
		my $message = join(" ", grep { defined $_ && length($_) } ($subject, $body));

		# normalize UTF-8 safely
		if (defined $message) {
			if (!Encode::is_utf8($message)) {
				eval {
					$message = decode('UTF-8', $message, Encode::FB_DEFAULT);
				};
			}
		}

		# Force safe UTF-8 byte output (CRITICAL FIX)
		if (Encode::is_utf8($message)) {
			$message = encode('UTF-8', $message, Encode::FB_CROAK);
		}

		log_warn(" Message is " . (Encode::is_utf8($message) ? "UTF-8 flagged" : "NOT UTF-8 flagged"),
			{-no_script_name => 1, -custom_tag => 'SMS OUT'});

		# Ensure destination exists BEFORE calling send_sms
		my $dest = $session->{_sms_to};

		unless ($dest && $message) {
			log_warn("Missing phone or message", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
			$smtp->reply(421, "Missing SMS data");
			return 0;
		}

		# Ensure message is Perl character string (NOT UTF-8 bytes)
		if (Encode::is_utf8($message)) {
			log_warn(" Message is already UTF-8 flagged",
				{-no_script_name => 1, -custom_tag => 'SMS OUT'});
		} else {
			log_warn(" Message is NOT UTF-8 flagged, decoding...",
				{-no_script_name => 1, -custom_tag => 'SMS OUT'});

			$message = decode('UTF-8', $message, Encode::FB_CROAK);
		}

		log_warn(" Message is now " . (Encode::is_utf8($message) ? "UTF-8 flagged" : "NOT UTF-8 flagged"),
			{-no_script_name => 1, -custom_tag => 'SMS OUT'});

		my $ok = send_sms($dest, $message);

		if ($ok) {
			log_info("✔ SMS to $dest sent successfully", {-no_script_name => 1, -custom_tag => 'SMS OUT' });
			return 1;
		} else {
			log_warn("❌ SMS to $dest failed", {-no_script_name => 1, -custom_tag => 'SMS OUT'});
			$smtp->reply(421, "SMS gateway temporarily down");
			return 0;
		}
	});

	$smtp->process || next;
}

1;
