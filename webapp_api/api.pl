#!/usr/bin/env perl
use strict;
use warnings;
use utf8;

use lib '/app/lib';

use Mojolicious::Lite;
use Mojo::JSON qw(false true);
use Nabovarme::Db;

sub _load_session {
	my ($token) = @_;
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

hook before_render => sub {
	my ($c, $args) = @_;
	$c->res->headers->header('Cache-Control' => 'no-store, no-cache, must-revalidate, max-age=0');
	$c->res->headers->header('Pragma'        => 'no-cache');
	$c->res->headers->header('Expires'       => '0');
};

get '/api/session' => sub {
	my ($c) = @_;
	my $token = $c->cookie('auth_token');

	my ($session, $err) = _load_session($token);
	unless ($session) {
		if (($err // '') eq 'db_unavailable' || ($err // '') eq 'db_error') {
			$c->res->headers->header('Retry-After' => '60');
			return $c->render(
				status => 503,
				json   => { authenticated => false, error => 'service_unavailable' },
			);
		}
		return $c->render(
			status => 401,
			json   => { authenticated => false, error => 'unauthorized' },
		);
	}

	return $c->render(
		status => 200,
		json   => {
			authenticated => true,
			is_admin      => $session->{is_admin} ? true : false,
			phone         => $session->{phone},
			username      => $session->{username},
			admin_groups  => $session->{admin_groups},
		},
	);
};

any '/api/session' => sub {
	my ($c) = @_;
	$c->res->headers->header('Allow' => 'GET, HEAD');
	return $c->render(status => 405, json => { error => 'method_not_allowed' });
};

app->start('daemon', '-l', 'http://*:3000');
