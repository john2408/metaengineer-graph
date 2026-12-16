# MetaEngineer Graph session terminal (zsh). Run the user's own .zshrc as
# usual, then put the agent wrappers back first on PATH: startup files often
# prepend their own folders, which would hide the wrappers.
ZDOTDIR=${MG_USER_ZDOTDIR:-$HOME}
# /etc/zshrc already ran with this folder as ZDOTDIR and may have pointed
# the history (and completion dump) here; send them back to the user's place.
if [[ "$HISTFILE" == "$MG_SHIM_ZDOTDIR"/* ]]; then
  HISTFILE=$ZDOTDIR/${HISTFILE##*/}
fi
[[ -f "$ZDOTDIR/.zshrc" ]] && . "$ZDOTDIR/.zshrc"
if [[ -n "$MG_AGENTS_DIR" ]]; then
  path=("$MG_AGENTS_DIR" ${path:#$MG_AGENTS_DIR})
fi
unset MG_SHIM_ZDOTDIR
