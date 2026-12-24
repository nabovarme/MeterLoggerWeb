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

	# GET: Fetch latest non-dismissed 'down' and latest 'up' notification per meter (serial)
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

		my @items;
		my %seen_meter_buckets;
		my %detail_url_cache;
		my %orphan_alarm_ids;
		my $requested_alarm_found = 0;
		my $requested_notif_found = 0;

		while (my $row = $sth->fetchrow_hashref) {
			my $is_up = 0;

			if (defined $requested_notif_id && defined $row->{id} && int($row->{id}) == $requested_notif_id) {
				if (!defined $row->{alarm_id} || defined $row->{joined_alarm_id}) {
					$requested_notif_found = 1;
				}
			}

			if (defined $row->{alarm_id}) {
				# Hide if alarm row was deleted and track orphan alarm IDs
				unless (defined $row->{joined_alarm_id}) {
					$orphan_alarm_ids{ int($row->{alarm_id}) } = 1;
					next;
				}

				if (defined $requested_alarm_id && int($row->{alarm_id}) == $requested_alarm_id) {
					$requested_alarm_found = 1;
				}

				my $meter_key = defined $row->{serial} && length $row->{serial}
					? $row->{serial}
					: "alarm:" . $row->{alarm_id};

				$is_up = (defined $row->{alarm_state} && $row->{alarm_state} == 0) ? 1 : 0;
				my $bucket = $is_up ? 'up' : 'down';

				next if $seen_meter_buckets{"$meter_key:$bucket"}++;

				$row->{event_type} = $bucket;

				# Only expose snooze_auth_key for active, repeating alarms
				if ($is_up || !defined $row->{repeat} || $row->{repeat} <= 0) {
					$row->{snooze_auth_key} = undef;
				}
			} else {
				$row->{event_type}      = 'other';
				$row->{snooze_auth_key} = undef;
			}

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

			delete $row->{joined_alarm_id};
			delete $row->{down_message};
			delete $row->{up_message};
			push @items, $row;
		}

		my $alarm_not_found = (defined $requested_alarm_id && !$requested_alarm_found) ? 1 : 0;
		my $notif_not_found = (defined $requested_notif_id && !$requested_notif_found) ? 1 : 0;

		if ($alarm_not_found && defined $requested_alarm_id && exists $orphan_alarm_ids{$requested_alarm_id}) {
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0 AND alarm_id = ?],
				undef, $phone, $requested_alarm_id
			);
		}

		$r->print(encode_json({
			success                => 1,
			notifications          => \@items,
			alarm_not_found        => $alarm_not_found ? JSON::true : JSON::false,
			notification_not_found => $notif_not_found ? JSON::true : JSON::false,
		}));
		return Apache2::Const::OK;
	}

	# POST: Soft-delete single notification ({ id, alarm_id? }) or all ({ all: true })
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

		my $id = $data->{id};
		unless ($id && $id =~ /^\d+$/) {
			$r->status(Apache2::Const::HTTP_BAD_REQUEST);
			$r->print(encode_json({ success => 0, error => "Missing id" }));
			return Apache2::Const::OK;
		}

		my $alarm_id = (defined $data->{alarm_id} && $data->{alarm_id} =~ /^\d+$/)
			? $data->{alarm_id}
			: undef;

		if (!defined $alarm_id) {
			($alarm_id) = $dbh->selectrow_array(
				q[SELECT alarm_id FROM push_messages WHERE id = ? AND phone = ?],
				undef, $id, $phone
			);
		}

		if (defined $alarm_id) {
			# Dismiss target row and all other undismissed notifications for this alarm_id
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE phone = ? AND dismissed = 0 AND (id = ? OR alarm_id = ?)],
				undef, $phone, $id, $alarm_id
			);
		} else {
			$dbh->do(
				q[UPDATE push_messages SET dismissed = 1 WHERE id = ? AND phone = ?],
				undef, $id, $phone
			);
		}

		$r->print(encode_json({ success => 1 }));
		return Apache2::Const::OK;
	}

	$r->status(Apache2::Const::HTTP_BAD_REQUEST);
	$r->print(encode_json({ success => 0, error => "Unsupported method" }));
	return Apache2::Const::OK;
}

1;
