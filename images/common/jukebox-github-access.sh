# jukebox-github-access.sh — shared GitHub access-request plumbing (M43 #639).
#
# Sourced by the git credential helper and the gh wrapper. POSIX sh, no new
# dependencies: the socket client is an embedded python3 stdlib one-shot
# (python3 ships in the base image). Never prints or stores a credential:
# the reply carries only the provider placeholder, which the supervisor
# substitutes at github.com:443 / api.github.com:443 (S18, S26).
#
# Wire protocol with the session host (one line each, '\n'-terminated):
#   helper/wrapper → host:  github-access-request v1 <repository>
#   host → helper/wrapper:  github-access-reply v1 allowed
#                           github-access-reply v1 refused <resolution>
# The repository is owner/repo, lowercased, one slash, '.git' stripped.
# Invariant 9: the repository is printed only to the caller's stderr (the
# user's terminal) — never logged by this library; the host logs codes only.

# Normalise a git path ('/owner/repo.git') to 'owner/repo', lowercased.
# Prints '' when the value is not a repository path.
jukebox_github_normalize_repo() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -e 's|^/||' -e 's|\.git$||' -e 's|/$||'
}

# Validate 'owner/repo' (GITHUB_REPOSITORY_PATTERN). Exit 0/1.
jukebox_github_valid_repo() {
  printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9._-]{0,99}/[a-z0-9][a-z0-9._-]{0,99}$'
}

# jukebox_github_request <repository>
# Sends the request to the session host and prints the reply line on stdout.
# Exit codes: 0 reply printed; 2 socket/timeout/protocol failure (caller
# prints its own console-naming message). The host's own bound (S26 Q1) is
# the authority; the helper waits slightly longer as a backstop.
jukebox_github_request() {
  repo=$1
  sock=${JUKEBOX_GH_ACCESS_SOCKET:-${HOME}/.jukebox/gh-access/helper.sock}
  [ -S "$sock" ] || return 2
  JUKEBOX_GH_REPO="$repo" JUKEBOX_GH_SOCK="$sock" python3 - <<'PY'
import os, socket, sys
repo = os.environ["JUKEBOX_GH_REPO"].encode("utf-8")
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
# Backstop above the host's GITHUB_ACCESS_REQUEST_TIMEOUT_MS; the host
# answers 'refused not_possible' at its own bound first.
sock.settimeout(150)
try:
    sock.connect(os.environ["JUKEBOX_GH_SOCK"])
    sock.sendall(b"github-access-request v1 " + repo + b"\n")
    sock.shutdown(socket.SHUT_WR)
    buf = b""
    while len(buf) < 256:
        chunk = sock.recv(256)
        if not chunk:
            break
        buf += chunk
except OSError:
    sys.exit(2)
print(buf.decode("utf-8", "replace").strip())
PY
}
