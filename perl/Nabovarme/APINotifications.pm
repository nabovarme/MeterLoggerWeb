package Nabovarme::APINotifications;

use strict;
use warnings;
use utf8;
use Apache2::RequestRec ();
use Apache2::RequestIO ();
use Apache2::Const -compile => qw(OK HTTP_FORBIDDEN HTTP_SERVICE_UNAVAILABLE HTTP_BAD_REQUEST);
use JSON qw(encode_json decode_json);
use URI::Escape qw(uri_escape);

use Nabovarme::Db;
use Nabovarme::Admin;
use Nabovarme::Push;

sub handler {
	my $r = shift;
	$r->content_type("application/json; charset=utf-8");
	$r->headers_out->set('Cache-Control' => 'no-cache, no-store, must-revalidate');

	my $admin = Nabovarme::Admin->new;
	my $phone = $admin->phone_by_cookie($r);

	unless ($phone) {
		$r->status(Apache2::Const::HTTP_FORBIDDEN);
		$r->print(encode_json({ success => 0, error => "Forbidden" }));
		return Apache2::Const::OK;
	}

	my $dbh = Nabovarme::Db->my_connect
		or return Apache2::Const::HTTP_SERVICE_UNAVAILABLE;

	# GET: Fetch non-dismissed notifications with per-meter/bucket counts
	if ($r->method eq 'GET') {
		my %query_args = map { split '=', $_, 2 } split '&', ($r->args // '');
		my $requested_alarm_id = (defined $query_args{alarm_id} && $query_args{alarm_id} =~ /^\d+$/)
			? int($query_args{alarm_id})
			: undef;
		my $requested_notif_id = (defined $query_args{id} && $query_args{id} =~ /^\d+$/)
			? int($query_args{id})
			: undef;

		my $sth = $dbh->prepare(q[
			SELECT
				pm.id,
				pm.alarm_id,
				pm.title,
				pm.message,
				pm.url,
				pm.unix_time,
				FROM_UNIXTIME(pm.unix_time, '%e.%c.%Y %H:%i') AS time_str,
				a.id AS joined_alarm_id,
				a.serial,
				LOWER(a.snooze_auth_key) AS snooze_auth_key,
				a.default_snooze,
				a.snooze,
				a.alarm_state,
				a.`repeat`,
				a.down_message,
				a.up_message
			FROM push_messages pm
			LEFT JOIN alarms a ON a.id = pm.alarm_id
			WHERE pm.phone = ?
			  AND pm.dismissed = 0
			ORDER BY pm.unix_time DESC, pm.id DESC
		]);
		$sth->execute($phone);

		my @raw_rows;
		my %bucket_counts;
		my %detail_url_cache;

		while (my $row = $sth->fetchrow_hashref) {
			my $is_up = 0;
			my $bucket_key;

			if (defined $row->{alarm_id}) {
				# Hide if alarm row was deleted
				next unless defined $row->{joined_alarm_id};

				my $meter_key = defined $row->{serial} && length $row->{serial}
					? $row->{serial}
					: "alarm:" . $row->{alarm_id};

				$is_up = (defined $row->{alarm_state} && $row->{alarm_state} == 0) ? 1 : 0;
				my $bucket = $is_up ? 'up' : 'down';
				$bucket_key = "$meter_key:$bucket";

				$row->{event_type} = $bucket;

				# Only expose snooze_auth_key for active, repeating alarms
				if ($is_up || !defined $row->{repeat} || $row->{repeat} <= 0) {
					$row->{snooze_auth_key} = undef;
				}
			} else {
				$bucket_key           = "single:" . $row->{id};
				$row->{event_type}    = 'other';
				$row->{snooze_auth_key} = undef;
			}

			$bucket_counts{$bucket_key}++;

			# Derive detail_url on-the-fly from alarm templates (expanding $serial and $id)
			my $detail_url;
			if (defined $row->{alarm_id}) {
				my $cache_key = $row->{alarm_id} . ':' . ($is_up ? 'up' : 'down');
				if (exists $detail_url_cache{$cache_key}) {
					$detail_url = $detail_url_cache{$cache_key};
				} else {
					my $raw_msg = $is_up
						? ($row->{up_message}   // $row->{down_message})
						: ($row->{down_message} // $row->{up_message});

					if (defined $raw_msg && $raw_msg ne '') {
						my $serial_val = defined $row->{serial} ? $row->{serial} : '';
						my $id_val     = defined $row->{alarm_id} ? $row->{alarm_id} : '';
						$raw_msg =~ s/\$serial\b/$serial_val/g;
						$raw_msg =~ s/\$id\b/$id_val/g;

						my %parsed = Nabovarme::Push::format_push_message($raw_msg);
						$detail_url = $parsed{detail_url};
					}

					# Fallback to meter details page when alarm belongs to a meter serial
					if ((!defined $detail_url || $detail_url eq '')
						&& defined $row->{serial} && length $row->{serial}) {
						$detail_url = '/detail.epl?serial=' . uri_escape($row->{serial});
					}

					$detail_url_cache{$cache_key} = $detail_url;
				}
			}
			$row->{detail_url} = $detail_url if defined $detail_url && $detail_url ne '';
			$row->{_bucket_key} = $bucket_key;

			delete $row->{joined_alarm_id};
			delete $row->{down_message};
			delete $row->{up_message};
			push @raw_rows, $row;
		}

		for my $row (@raw_rows) {
			my $bk = delete $row->{_bucket_key};
			$row->{bucket_count} = $bucket_counts{$bk} || 1;
		}

		my $alarm_not_found = 0;
		if (defined $requested_alarm_id) {
			my ($alarm_exists) = $dbh->selectrow_array(
				q[SELECT 1 FROM alarms WHERE id = ? LIMIT 1],
				undef, $requested_alarm_id
			);
			$alarm_not_found = $alarm_exists ? 0 : 1;
		}

		my $notif_not_found = 0;
		if (defined $requested_notif_id) {
			my ($dismissed) = $dbh->selectrow_array(
				q[SELECT dismissed FROM push_messages WHERE id = ? AND phone = ? LIMIT 1],
				undef, $requested_notif_id, $phone
			);
			if (!defined $dismissed || int($dismissed) == 1) {
				$notif_not_found = 1;
			}
		}

		$r->print(encode_json({
			success                => 1,
			notifications          => \@raw_rows,
			alarm_not_found        => $alarm_not_found ? JSON::true : JSON::false,
			notification_not_found => $notif_not_found ? JSON::true : JSON::false,
		}));
		return Apache2::Const::OK;
	}

	# POST: Soft-delete single notification ({ id }), batch ({ ids: [...] }), or all ({ all: true })
	if ($r->method eq 'POST') {
		my $body = '';
		my $len = $r->headers_in->{'Content-Length'} || 0;
		$r->read($body, $len) if $len > 0;
		my $data = eval { decode_json($body) } || {};

		if ($data->{all}) {
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0],
				undef, $phone
			);
			$r->print(encode_json({ success => 1 }));
			return Apache2::Const::OK;
		}

		if (ref $data->{ids} eq 'ARRAY' && @{ $data->{ids} }) {
			my @valid_ids = grep { defined $_ && /^\d+$/ } @{ $data->{ids} };
			unless (@valid_ids) {
				$r->status(Apache2::Const::HTTP_BAD_REQUEST);
				$r->print(encode_json({ success => 0, error => "Invalid ids" }));
				return Apache2::Const::OK;
			}

			my $placeholders = join ',', ('?') x @valid_ids;
			$dbh->do(
				qq[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0 AND id IN ($placeholders)],
				undef, $phone, @valid_ids
			);
			$r->print(encode_json({ success => 1, dismissed => scalar(@valid_ids) }));
			return Apache2::Const::OK;
		}

		my $id = $data->{id};
		unless ($id && $id =~ /^\d+$/) {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Missing id" }));
			return Apache2::Const::OK;
		}

		$dbh->do(
			q[UPDATE push_messages SET dismissed = 1 WHERE id = ? AND phone = ? AND dismissed = 0],
			undef, $id, $phone
		);

		$r->print(encode_json({ success => 1 }));
		return Apache2::Const::OK;
	}

	$r->status(Apache2::Const::HTTP_BAD_REQUEST);
	$r->print(encode_json({ success => 0, error => "Unsupported method" }));
	return Apache2::Const::OK;
}

1;
