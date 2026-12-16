package Nabovarme::Db;

use strict;
use warnings;
use utf8;
use DBI;

# Keep a persistent lexical handle cache per process and thread (e.g. mod_perl or threads)
my %dbh_cache;

sub _conn_key {
	my $tid = ($INC{'threads.pm'} && threads->can('tid')) ? threads->tid() : 0;
	return "$$:$tid";
}

sub my_connect {
	my $key = _conn_key();

	# 1. Fast path: check if our connection for this process/thread is alive and kicking
	if (my $dbh = $dbh_cache{$key}) {
		return $dbh if eval { $dbh->ping };
		eval { $dbh->disconnect };
		delete $dbh_cache{$key};
	}

	# 2. Slow path: open a dedicated connection for this process/thread
	my $dbh = DBI->connect(
		'dbi:mysql:',
		'',
		'',
		{ 
			mysql_read_default_file => '/etc/mysql/my.cnf', 
			mysql_auto_reconnect    => 1, 
			mysql_enable_utf8mb4    => 1,
			InactiveDestroy         => 1,
			PrintError              => 0,
			RaiseError              => 0,
		}
	);
	
	unless ($dbh) {
		warn "DB connect failed: $DBI::errstr";
		return undef;
	}
	
	$dbh_cache{$key} = $dbh;
	return $dbh;
}

1;
