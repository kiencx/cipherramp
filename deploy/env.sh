# On the laptop, in every new terminal, zsh or bash:   . deploy/env.sh <ip of the machine>
# Sets CR_HOST and CR_SSH for the scripts of this folder, and `m <command>`, which runs a command on the machine.
# Not HOST: in zsh that is the name of this Mac.
# CR_KEY and CR_PORT: another key and port, for the rehearsal.
if [ -z "${1:-}" ] || [ ! -f deploy/env.sh ]; then
  echo 'in the folder of this repository:   . deploy/env.sh <ip>'
else
  CR_HOST="ubuntu@$1"
  CR_KEY="${CR_KEY:-$(cd .. && pwd)/cipherramp-local/ssh/ovh_cipherramp}"
  case $CR_KEY in *' '*) echo "the scripts cannot use a key whose path has a space: $CR_KEY" ;; esac
  CR_SSH="ssh -i $CR_KEY -p ${CR_PORT:-22}"
  export CR_HOST CR_SSH CR_KEY
  # Not `$CR_SSH "$CR_HOST"`: zsh does not split a variable into words.
  m() { ssh -i "$CR_KEY" -p "${CR_PORT:-22}" "$CR_HOST" "$@"; }
  [ -f "$CR_KEY" ] || echo "there is no key at $CR_KEY"
  echo "m runs commands on $CR_HOST"
fi
