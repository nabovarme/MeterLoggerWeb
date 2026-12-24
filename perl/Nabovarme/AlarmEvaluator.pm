package Nabovarme::AlarmEvaluator;

use strict;
use warnings;
use utf8;
use Scalar::Util qw(refaddr);
use Statistics::Basic qw(median);
use Nabovarme::ConditionEvaluator qw(evaluate);

use constant VALVE_CLOSE_DELAY => 600;
use constant LEAKAGE_DELAY     => 300;

my %CACHE_FIELDS_CACHE;

sub _samples_cache_fields {
	my ($dbh) = @_;
	my $key = refaddr($dbh) // "$dbh";
	return $CACHE_FIELDS_CACHE{$key} if $CACHE_FIELDS_CACHE{$key};

	my %fields;
	my $sth = eval { $dbh->prepare("DESCRIBE samples_cache") };
	if ($sth && eval { $sth->execute() }) {
		while (my $row = $sth->fetchrow_hashref) {
			$fields{ $row->{Field} } = 1 if defined $row->{Field};
		}
		$CACHE_FIELDS_CACHE{$key} = \%fields;
	}
	return \%fields;
}

sub evaluate_condition {
	my ($dbh, $alarm) = @_;
	return { condition_state => 0, condition_error => 'missing alarm', condition_warning => undef, rpn => undef }
		unless $dbh && $alarm;

	my $condition = $alarm->{condition};
	return { condition_state => 0, condition_error => 'undef expression', condition_warning => undef, rpn => undef }
		unless defined $condition && $condition ne '';

	my $closed_status = _resolved_closed_status($alarm);
	my $ctx = { %$alarm, closed_status => $closed_status };

	my $interpolated = _interpolate_variables($dbh, $condition, $ctx);
	my $res = evaluate($interpolated);

	return {
		condition_state   => $res->{result} ? 1 : 0,
		condition_error   => $res->{error},
		condition_warning => $res->{warning},
		parsed_condition  => $interpolated,
		rpn               => $res->{rpn},
	};
}

sub _resolved_closed_status {
	my ($alarm) = @_;
	my $installed = $alarm->{valve_installed} || 0;
	my $status    = $alarm->{valve_status}    || '';
	return 0 unless $installed && $status =~ /close/i;

	my $since = $alarm->{valve_closed_since};
	return undef unless defined $since && $since =~ /^\d+$/;

	my $delay = (defined $alarm->{valve_close_delay} && $alarm->{valve_close_delay} ne '')
		? $alarm->{valve_close_delay}
		: VALVE_CLOSE_DELAY;

	return (time() - $since >= $delay) ? 1 : undef;
}

sub _interpolate_variables {
	my ($dbh, $text, $alarm) = @_;
	my @vars = ($text =~ /\$(\w+)/g);

	for my $var (@vars) {
		my $val = _resolve_var($dbh, $var, $alarm);
		$val = 0 if !defined $val || $val eq '';
		$text =~ s/\$$var\b/$val/g;
	}
	return $text;
}

sub _resolve_var {
	my ($dbh, $var, $alarm) = @_;
	my $serial = $alarm->{serial};

	if ($var eq 'info' || $var eq 'valve_status' || $var eq 'valve_installed' || $var eq 'last_updated') {
		return $alarm->{$var};
	}
	return $serial if $var eq 'serial';

	if ($var eq 'offline') {
		my $sth = $dbh->prepare("SELECT last_updated FROM meters WHERE serial = ? LIMIT 1");
		$sth->execute($serial);
		my ($lu) = $sth->fetchrow_array;
		return time() - ($lu || time());
	}

	if ($var eq 'ac_fault') {
		my $sth = $dbh->prepare(q[
			SELECT param
			FROM log
			WHERE serial = ?
			  AND function = 'ac_current_watchdog'
			ORDER BY unix_time DESC, id DESC
			LIMIT 1
		]);
		$sth->execute($serial);
		my ($param) = $sth->fetchrow_array;
		return (defined $param && $param =~ /^error=zero_current\b/i) ? 1 : 0;
	}

	if ($var eq 'closed') {
		return $alarm->{closed_status};
	}

	if ($var eq 'leakage') {
		return 0 unless defined $alarm->{closed_status} && $alarm->{closed_status} == 1;
		my $since = $alarm->{leak_since};
		return 0 unless defined $since && $since =~ /^\d+$/;

		my $sth = $dbh->prepare(q[
			SELECT flow FROM samples_cache WHERE serial = ? ORDER BY unix_time DESC LIMIT 1
		]);
		$sth->execute($serial);
		my ($flow) = $sth->fetchrow_array;
		$flow ||= 0;
		return 0 if $flow <= 0;

		my $delay = (defined $alarm->{leakage_delay} && $alarm->{leakage_delay} ne '')
			? $alarm->{leakage_delay}
			: LEAKAGE_DELAY;
		return (time() - $since >= $delay) ? $flow : 0;
	}

	if ($var eq 'volume_day' || $var eq 'energy_day') {
		my $column = $var eq 'volume_day' ? 'volume' : 'energy';
		my $delay  = (defined $alarm->{valve_close_delay} && $alarm->{valve_close_delay} ne '')
			? $alarm->{valve_close_delay}
			: VALVE_CLOSE_DELAY;
		my $since  = time() - 86400 - $delay;

		my $sth = $dbh->prepare(qq[
			SELECT $column FROM samples_cache
			WHERE serial = ? AND unix_time > ? ORDER BY unix_time ASC LIMIT 1
		]);
		$sth->execute($serial, $since);
		my ($first_val) = $sth->fetchrow_array;
		$first_val //= 0;

		$sth = $dbh->prepare(qq[
			SELECT $column FROM samples_cache
			WHERE serial = ? AND unix_time > ? ORDER BY unix_time DESC LIMIT 1
		]);
		$sth->execute($serial, $since);
		my ($last_val) = $sth->fetchrow_array;
		$last_val //= 0;

		my $delta = $last_val - $first_val;
		return ($delta < 0 ? 0 : $delta) + 0;
	}

	my $cache_fields = _samples_cache_fields($dbh);
	if ($cache_fields->{$var}) {
		my $sth = $dbh->prepare(qq[
			SELECT `$var` FROM samples_cache
			WHERE serial = ? ORDER BY unix_time DESC LIMIT 5
		]);
		$sth->execute($serial);
		my $rows = $sth->fetchall_arrayref;
		return 0 unless @$rows;

		my @values = map { defined $_->[0] ? $_->[0] + 0.0 : () } @$rows;
		return "\$$var" unless @values;

		return median(@values) + 0.0;
	}

	return "\$$var";
}

1;
