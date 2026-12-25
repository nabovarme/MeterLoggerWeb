package SessionService;
use strict;
use warnings;

sub verify_session {
    my ($c) = @_;
    my $cookie = $c->cookie('auth_token');
    my $hdr_user = $c->req->headers->header('X-Auth-User');
    if (!$cookie && !$hdr_user) {
        return { ok => 0, status => 401, error => 'Unauthorized' };
    }
    return {
        ok => 1,
        status => 200,
        data => {
            user => $hdr_user // 'verified',
            is_admin => 0,
            admin_groups => [],
        }
    };
}

sub is_admin {
    my ($session) = @_;
    return ($session && $session->{is_admin}) ? 1 : 0;
}

1;
