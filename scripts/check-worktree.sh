#!/bin/sh
# Source from a Git checkout to create and remove detached worktrees with shared node_modules.
root=$(git rev-parse --show-toplevel)
modules="$root/node_modules"
[ -d "$modules" ] || modules="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/node_modules"
dir=

add_check_worktree() {
	if [ ! -d "$modules" ]; then
		echo "Missing node_modules: $modules" >&2
		return 1
	fi
	dir=$(mktemp -d) || return
	git -C "$root" worktree add --quiet --detach "$dir" "$1" || return
	ln -s "$modules" "$dir/node_modules"
}

remove_check_worktree() {
	[ -n "$dir" ] || return 0
	if [ -f "$dir/.git" ]; then
		git -C "$root" worktree remove --force "$dir" || return
	elif [ -d "$dir" ]; then
		rmdir "$dir" || return
	fi
	dir=
}
