#!/usr/bin/env bash
set -euo pipefail

case "$#:${1:-}" in
	0:) apply=0 ;;
	1:--apply) apply=1 ;;
	*) echo "usage: $0 [--apply]" >&2; exit 2 ;;
esac

common="$(git rev-parse --path-format=absolute --git-common-dir)"
LC_ALL=C TZ=UTC perl - "$common" "$apply" <<'PERL'
use strict;
use warnings;
use POSIX qw(strftime);
use Time::Piece ();

my ($common, $apply) = @ARGV;
chdir $common or die "chdir $common: $!\n";
my ($panel, $archive) = qw(.review-panel .review-panel-archive);
die "review panel root is a symlink\n" if -l $panel || -l $archive;
if (!-d $panel) {
    print "review panel: no commit folders\n";
    exit;
}
my $cutoff = time - 7 * 86400;
my $date = strftime('%Y-%m-%d %H:%M:%S UTC', gmtime($cutoff - 1));
my (%commits, %keep, %pending);

open my $walk, '-|', 'find', $panel, '-mindepth', '1', '(',
    '-newermt', $date, '-print0', '-prune', '-o', '(',
    '-type', 'd', '!', '-path', "$panel/*/*", '-o',
    '-type', 'f', '-path', "$panel/*/*/pid", '!', '-path', "$panel/*/*/*/*", ')', '-print0', ')'
    or die "start review panel scan: $!\n";
{
    local $/ = "\0";
    while (my $path = <$walk>) {
        chomp $path;
        my (undef, $sha, $entry) = split '/', $path, 3;
        next unless $sha =~ /\A[0-9a-f]{7,40}(?:-[0-9a-f]{40})?\z/;
        if (!defined $entry) {
            my @info = lstat $path;
            next unless @info && -d _;
            $commits{$sha} = $info[0];
            $keep{$sha} = 1 if $info[9] >= $cutoff;
        } elsif ($entry =~ m{\A[^/]+/pid\z}) {
            $keep{$sha} = 1 if ((lstat $path)[9] // 0) >= $cutoff;
            push @{$pending{$sha}}, $path;
        } else {
            $keep{$sha} = 1;
        }
    }
}
close $walk or die "review panel scan failed\n";

sub record_line {
    my ($path) = @_;
    open my $file, '<', $path or die "read $path: $!\n";
    my $line = <$file> // '';
    chomp $line;
    return $line;
}

my %unfinished;
for my $sha (keys %pending) {
    next if $keep{$sha};
    for my $path (@{$pending{$sha}}) {
        my $run = substr($path, 0, -4);
        next if -f "$run/done" || !-f $path;
        my $pid = record_line($path);
        next unless $pid =~ /\A[1-9][0-9]*\z/;
        push @{$unfinished{$pid}}, [$sha, $run];
    }
}

my @pids = keys %unfinished;
while (@pids) {
    my @batch = splice @pids, 0, 128;
    open my $ps, '-|', 'ps', '-o', 'pid=,lstart=', '-p', join(',', $$, @batch)
        or die "start review panel liveness check: $!\n";
    while (my $line = <$ps>) {
        my ($pid, $stamp) = $line =~ /^\s*(\d+)\s+(\S.*?)[ \t]*\n$/;
        die "unexpected ps output in review panel liveness check\n" unless defined $pid;
        next unless exists $unfinished{$pid};
        my $started = Time::Piece->strptime($stamp, '%a %b %e %T %Y')->epoch;
        for my $record (@{$unfinished{$pid}}) {
            my ($sha, $run) = @$record;
            my $epoch = -f "$run/start-epoch" ? record_line("$run/start-epoch") : '';
            $keep{$sha} = 1 unless $epoch =~ /\A[0-9]+\z/ && $started > $epoch;
        }
    }
    close $ps or die "review panel liveness check failed\n";
}

sub move_records {
    system('mv', '-n', '--', @_) == 0 or die "review panel move failed\n";
}

sub merge_records {
    my ($source, $target) = @_;
    opendir my $runs, $source or die "open $source: $!\n";
    for my $name (readdir $runs) {
        next if $name eq '.' || $name eq '..';
        my $to = "$target/$name";
        my $suffix = 0;
        $to = "$target/$name." . ++$suffix while lstat $to;
        move_records("$source/$name", $to);
    }
    closedir $runs;
    rmdir $source or die "remove empty $source: $!\n";
}

sub print_summary {
    my ($moved, $kept) = @_;
    printf "review panel: %s %d commit folders, %s %d\n",
        $apply ? 'moved' : 'would move', $moved, $apply ? 'kept' : 'would keep', $kept;
}

my @old = grep { !$keep{$_} } keys %commits;
if (!$apply || !@old) {
    print_summary(scalar @old, keys(%commits) - @old);
    exit;
}

mkdir $archive or die "mkdir $archive: $!\n" unless -d $archive;
my $archive_device = (stat $archive)[0];
my ($moved, @batch) = (0);
while (@old) {
    for my $sha (splice @old, 0, 128) {
        my ($source, $target) = ("$panel/$sha", "$archive/$sha");
        next if grep { ((lstat $_)[9] // 0) >= $cutoff } $source, glob("$source/*"), @{$pending{$sha} // []};
        die "review panel archive must be on the same filesystem\n" if $commits{$sha} != $archive_device;
        if (my @target = lstat $target) {
            die "invalid review panel archive directory: $target\n" unless -d _ && $target[0] == $archive_device;
            merge_records($source, $target);
            ++$moved;
        } else {
            push @batch, $source;
        }
    }
    next unless @batch;
    move_records(@batch, "$archive/");
    $moved += grep { !-d $_ } @batch;
    @batch = ();
}
print_summary($moved, keys(%commits) - $moved);
PERL
