# MetaEngineer Graph session terminal (zsh). Load the user's own .zshenv
# from their real ZDOTDIR, then keep this folder as ZDOTDIR so the .zshrc
# below runs next.
MG_SHIM_ZDOTDIR=$ZDOTDIR
if [[ -f "$MG_USER_ZDOTDIR/.zshenv" ]]; then
  ZDOTDIR=$MG_USER_ZDOTDIR
  . "$MG_USER_ZDOTDIR/.zshenv"
  # Like zsh itself: an unset or empty ZDOTDIR means $HOME.
  MG_USER_ZDOTDIR=${ZDOTDIR:-$HOME}
  ZDOTDIR=$MG_SHIM_ZDOTDIR
fi
