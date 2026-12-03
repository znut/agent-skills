use strict;
use warnings;
use Fcntl qw(:DEFAULT :flock F_SETFD);

my ($dir, $count, $worktree, @command) = @ARGV;
while (1) {
    my @holders;
    for my $slot (1..$count) {
        sysopen(my $fh, "$dir/$slot", O_RDWR | O_CREAT, 0600) or die "slot $slot: $!\n";
        if (flock($fh, LOCK_EX | LOCK_NB)) {
            truncate($fh, 0) or die "slot $slot: $!\n";
            seek($fh, 0, 0) or die "slot $slot: $!\n";
            print $fh "$worktree\n" or die "slot $slot: $!\n";
            $fh->flush or die "slot $slot: $!\n";
            fcntl($fh, F_SETFD, 0) or die "slot $slot: $!\n";
            exec @command or die "exec: $!\n";
        }
        seek($fh, 0, 0);
        my $holder = <$fh> // '(starting)';
        chomp $holder;
        push @holders, "$slot: $holder";
    }
    print STDERR "heavy slots busy (", join(', ', @holders), "); waiting\n";
    sleep 5;
}
