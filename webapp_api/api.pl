#!/usr/bin/env perl
use strict;
use warnings;
use utf8;

use FindBin;
use lib '/app/lib';
use lib "$FindBin::Bin/services";

use Mojolicious::Lite -signatures;
use Mojo::JSON qw(false true);
use Nabovarme::Db;

use SessionService;
use MeterService;
use AlarmService;
use NotificationService;
use NetworkService;
use WiFiService;
use PaymentService;
use FirmwareService;

hook before_render => sub ($c, $args) {
	$c->res->headers->header('Cache-Control' => 'no-store, no-cache, must-revalidate, max-age=0');
	$c->res->headers->header('Pragma'        => 'no-cache');
	$c->res->headers->header('Expires'       => '0');
};

sub _load_session_from_db ($token) {
	return (undef, 'unauthorized') unless defined $token && $token =~ /^[A-Za-z0-9_-]{16,128}$/;

	my $dbh = Nabovarme::Db->my_connect;
	return (undef, 'db_unavailable') unless $dbh;

	my $auth = eval {
		$dbh->selectrow_hashref(
			q{
				SELECT phone, auth_state
				FROM sms_auth
				WHERE cookie_token = ?
				  AND auth_state = 'sms_code_verified'
				ORDER BY unix_time DESC
				LIMIT 1
			},
			undef,
			$token,
		);
	};
	return (undef, 'db_error') if $@;
	return (undef, 'unauthorized') unless $auth && defined $auth->{phone} && $auth->{phone} ne '';

	my $phone = $auth->{phone};
	my $user  = eval {
		$dbh->selectrow_hashref(
			q{
				SELECT username, admin_group
				FROM users
				WHERE phone = ? OR FIND_IN_SET(?, phone) > 0
				LIMIT 1
			},
			undef,
			$phone,
			$phone,
		);
	};
	return (undef, 'db_error') if $@;

	my $admin_group = ($user && defined $user->{admin_group}) ? $user->{admin_group} : '';
	my @groups      = ($admin_group ne '' && $admin_group ne '0')
		? (grep { length } split /\s*,\s*/, $admin_group)
		: ();

	return ({
		authenticated => 1,
		is_admin      => (@groups > 0) ? 1 : 0,
		phone         => $phone,
		username      => ($user && defined $user->{username}) ? $user->{username} : '',
		admin_groups  => \@groups,
	}, undef);
}

helper load_session => sub ($c) {
	my $token = $c->cookie('auth_token');
	my ($session, $err) = _load_session_from_db($token);

	unless ($session) {
		if (($err // '') eq 'db_unavailable' || ($err // '') eq 'db_error') {
			return (undef, 503, 'service_unavailable');
		}
		return (undef, 401, 'unauthorized');
	}

	return ($session, 200, undef);
};

# Public & exception routes registered outside the SMS-login guard
get '/api/ota_firmware' => sub ($c) {
	$c->render(status => 501, text => 'TODO: wire APIOtaFirmware service');
};

any [qw(GET POST)] => '/api/snooze/:auth_key' => sub ($c) {
	$c->render(status => 501, json => { success => false, error => 'not_implemented' });
};

any [qw(GET POST)] => '/api/snooze/:auth_key/:seconds' => sub ($c) {
	$c->render(status => 501, json => { success => false, error => 'not_implemented' });
};

# Global /api guard (matches Apache SMSAuth DB failure 503 + Retry-After: 60)
under '/api' => sub ($c) {
	my $path = $c->req->url->path->to_string;
	return 1 if $path eq '/api/ota_firmware' || $path =~ m{^/api/snooze(?:/|$)};

	my ($session, $status, $err) = $c->load_session;
	unless ($session) {
		$c->res->headers->header('Retry-After' => '60') if $status == 503;
		$c->render(
			status => $status,
			json   => { authenticated => false, success => false, error => $err },
		);
		return undef;
	}

	$c->stash(session => $session);
	return 1;
};

# Load modular route files (note: routes inside routes/*.pl should use `app->routes` or `$r` passed in)
for my $route_file (sort glob "$FindBin::Bin/routes/*.pl") {
	my $code = do {
		open my $fh, '<:encoding(UTF-8)', $route_file or die "Cannot open $route_file: $!";
		local $/;
		<$fh>;
	};
	my $sub = eval "sub { my (\$app) = \@_; $code }" or die "Failed compiling $route_file: $@";
	$sub->(app);
}

any '/api/session' => sub ($c) {
	$c->res->headers->header('Allow' => 'GET, HEAD');
	return $c->render(status => 405, json => { error => 'method_not_allowed' });
};

app->start('daemon', '-l', 'http://*:3000');
