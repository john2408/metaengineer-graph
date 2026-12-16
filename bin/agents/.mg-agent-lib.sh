# shellcheck shell=sh
# Shared by the MetaEngineer Graph agent wrappers in this folder.

# Print the real executable for $1: the first one on PATH that is not one of
# these wrappers: not this folder, not a symlink to it, and not a copy (the
# wrappers carry a marker line), so lookup can never loop.
# PATH is split by hand (no word splitting or globbing); an empty entry means
# the current directory, as for the shell itself.
mg_find_real() {
  mg_name=$1
  mg_self=$(realpath "$0" 2>/dev/null || printf '%s' "$0")
  mg_self_dir=${mg_self%/*}
  mg_rest=$PATH
  while :; do
    case $mg_rest in
      *:*) mg_dir=${mg_rest%%:*}; mg_rest=${mg_rest#*:}; mg_last= ;;
      *) mg_dir=$mg_rest; mg_last=1 ;;
    esac
    [ -n "$mg_dir" ] || mg_dir=.
    mg_cand=$mg_dir/$mg_name
    if [ -f "$mg_cand" ] && [ -x "$mg_cand" ]; then
      mg_res=$(realpath "$mg_cand" 2>/dev/null || printf '%s' "$mg_cand")
      if [ "$mg_res" != "$mg_self" ] &&
        [ "${mg_res%/*}" != "$mg_self_dir" ] &&
        ! head -c 600 "$mg_res" 2>/dev/null |
        grep -q 'MetaEngineer Graph session wrapper'; then
        printf '%s\n' "$mg_cand"
        return 0
      fi
    fi
    [ -z "$mg_last" ] || return 1
  done
}

# Print this session's pending first message and consume it, exactly once:
# `mv` is atomic, so only one agent start can claim it.
mg_claim_prompt() {
  [ -n "${MG_PROMPT_FILE:-}" ] || return 1
  mg_tmp="$MG_PROMPT_FILE.claimed.$$"
  mv "$MG_PROMPT_FILE" "$mg_tmp" 2>/dev/null || return 1
  cat "$mg_tmp"
  rm -f "$mg_tmp"
}


# A prompt is never read as a CLI option, even if it starts with "-".
mg_as_prompt() {
  case $1 in
    -*) printf ' %s' "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}
