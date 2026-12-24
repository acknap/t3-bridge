# Starts a provider process in the sandbox: sh -c <this> <name> <tag> "<names the caller set>" <command> [argument...]
# It records its process id under the tag, so that sandbox/signal.sh can end it, and gives the command the variables of
# the template's file ~/.config/t3-sandbox/env (NAME=value lines), except those the caller set.
tag=$1
set_names=" $2 "
shift 2
mkdir -p "$HOME/.cache/t3-sandbox"
printf '%s\n' "$$" > "$HOME/.cache/t3-sandbox/$tag"
if [ -r "$HOME/.config/t3-sandbox/env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    name=${line%%=*}
    case $line in *=*) ;; *) continue ;; esac
    case $name in '' | [0-9]* | *[!A-Za-z0-9_]*) continue ;; esac
    case $set_names in *" $name "*) continue ;; esac
    export "$name=${line#*=}"
  done < "$HOME/.config/t3-sandbox/env"
fi
unset line name set_names tag
export PATH="$HOME/.local/bin:$PATH"
exec "$@"
