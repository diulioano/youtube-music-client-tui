#!/usr/bin/env sh
# ytm-tui installer for Linux (and macOS)
# Usage:
#   curl -fsSL https://diuliano.com/ytmusic/install.sh | sh
#   curl -fsSL https://diuliano.com/ytmusic/install.sh | sh -s -- --uninstall

set -eu

REPO="${YTM_REPO:-diulioano/youtube-music-client-tui}"
REF="${YTM_REF:-main}"
REPO_URL="${YTM_REPO_URL:-https://github.com/${REPO}.git}"
TARBALL_URL="${YTM_TARBALL_URL:-https://github.com/${REPO}/archive/${REF}.tar.gz}"
INSTALL_DIR="${YTM_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ytm-tui}"
BIN_DIR="${YTM_BIN_DIR:-$HOME/.local/bin}"
SKIP_DEPS="${YTM_SKIP_DEPS:-0}"
ACTION="install"
TMP_DIR=""
PKG_MANAGER=""
APT_UPDATED=0

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET='\033[0m'
  C_BOLD='\033[1m'
  C_DIM='\033[2m'
  C_GREEN='\033[32m'
  C_YELLOW='\033[33m'
  C_RED='\033[31m'
  C_CYAN='\033[36m'
else
  C_RESET=''
  C_BOLD=''
  C_DIM=''
  C_GREEN=''
  C_YELLOW=''
  C_RED=''
  C_CYAN=''
fi

info() { printf '%b==>%b %s\n' "${C_CYAN}${C_BOLD}" "${C_RESET}" "$1"; }
ok()   { printf '%b  ✓%b %s\n' "${C_GREEN}${C_BOLD}" "${C_RESET}" "$1"; }
warn() { printf '%b  !%b %s\n' "${C_YELLOW}${C_BOLD}" "${C_RESET}" "$1" >&2; }
die()  { printf '%b  ✗%b %s\n' "${C_RED}${C_BOLD}" "${C_RESET}" "$1" >&2; exit 1; }

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT INT TERM

usage() {
  cat <<EOF
ytm-tui installer

Uso:
  install.sh [opções]

Opções:
  --uninstall       Remove ytm-tui (mantém ~/.ytm-tui.json e ~/.ytm-tui-auth.json)
  --skip-deps       Não tenta instalar mpv, yt-dlp ou Bun automaticamente
  --dir <caminho>   Diretório de instalação (padrão: $INSTALL_DIR)
  --bin-dir <dir>   Diretório do executável (padrão: $BIN_DIR)
  --branch <ref>    Branch, tag ou commit do repositório (padrão: $REF)
  -h, --help        Mostra esta ajuda

Variáveis de ambiente:
  YTM_INSTALL_DIR, YTM_BIN_DIR, YTM_REF, YTM_REPO, YTM_SKIP_DEPS=1
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --uninstall|uninstall)
        ACTION="uninstall"
        shift
        ;;
      --skip-deps)
        SKIP_DEPS=1
        shift
        ;;
      --dir)
        [ $# -ge 2 ] || die "Falta o valor para --dir"
        INSTALL_DIR="$2"
        shift 2
        ;;
      --bin-dir)
        [ $# -ge 2 ] || die "Falta o valor para --bin-dir"
        BIN_DIR="$2"
        shift 2
        ;;
      --branch|--ref)
        [ $# -ge 2 ] || die "Falta o valor para $1"
        REF="$2"
        TARBALL_URL="https://github.com/${REPO}/archive/${REF}.tar.gz"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Opção desconhecida: $1 (use --help)"
        ;;
    esac
  done
}

has_cmd() {
  command -v "$1" >/dev/null 2>&1
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

ensure_safe_dir() {
  case "$1" in
    ""|"/"|"$HOME"|"$HOME/")
      die "Diretório inválido ou inseguro: '$1'"
      ;;
  esac
}

detect_os() {
  OS="$(uname -s 2>/dev/null || printf 'unknown')"
  ARCH="$(uname -m 2>/dev/null || printf 'unknown')"
  case "$OS" in
    Linux|Darwin) ;;
    *)
      die "Sistema não suportado ($OS). No Windows, use: winget install Oven-sh.Bun mpv-player.mpv-CI.MSVC yt-dlp.yt-dlp"
      ;;
  esac
}

detect_pkg_manager() {
  if [ "$OS" = "Darwin" ]; then
    if has_cmd brew; then PKG_MANAGER="brew"; fi
    return
  fi

  for pm in apt-get dnf pacman zypper apk xbps-install; do
    if has_cmd "$pm"; then
      PKG_MANAGER="$pm"
      return
    fi
  done
}

run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif has_cmd sudo; then
    sudo "$@"
  elif has_cmd doas; then
    doas "$@"
  else
    die "Permissão de administrador necessária para executar: $* (instale sudo/doas ou instale os pacotes manualmente)"
  fi
}

install_system_pkgs() {
  [ $# -gt 0 ] || return 0
  [ -n "$PKG_MANAGER" ] || die "Gerenciador de pacotes não detectado. Instale manualmente: $*"

  info "Instalando pacotes do sistema ($PKG_MANAGER): $*"
  case "$PKG_MANAGER" in
    apt-get)
      if [ "$APT_UPDATED" -eq 0 ]; then
        run_as_root apt-get update
        APT_UPDATED=1
      fi
      run_as_root apt-get install -y "$@"
      ;;
    dnf)
      run_as_root dnf install -y "$@"
      ;;
    pacman)
      run_as_root pacman -Sy --noconfirm --needed "$@"
      ;;
    zypper)
      run_as_root zypper --non-interactive install "$@"
      ;;
    apk)
      run_as_root apk add "$@"
      ;;
    xbps-install)
      run_as_root xbps-install -Sy "$@"
      ;;
    brew)
      brew install "$@"
      ;;
    *)
      die "Gerenciador de pacotes não suportado: $PKG_MANAGER"
      ;;
  esac
}

download_file() {
  dl_url="$1"
  dl_dest="$2"
  if has_cmd curl; then
    curl -fsSL "$dl_url" -o "$dl_dest"
  elif has_cmd wget; then
    wget -qO "$dl_dest" "$dl_url"
  else
    die "É necessário curl ou wget para baixar arquivos."
  fi
}

find_bun() {
  if has_cmd bun; then
    command -v bun
  elif [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
    printf '%s\n' "$BUN_INSTALL/bin/bun"
  elif [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
  else
    return 1
  fi
}

ensure_dependencies() {
  if [ "$SKIP_DEPS" = "1" ]; then
    warn "Pulando instalação automática de dependências (--skip-deps)."
    return 0
  fi

  detect_pkg_manager

  # Collect missing system packages in one pass.
  missing_pkgs=""
  if ! has_cmd mpv; then
    missing_pkgs="$missing_pkgs mpv"
  fi
  if ! has_cmd curl && ! has_cmd wget; then
    missing_pkgs="$missing_pkgs curl"
  fi
  if ! find_bun >/dev/null 2>&1; then
    if ! has_cmd curl; then
      case " $missing_pkgs " in
        *" curl "*) ;;
        *) missing_pkgs="$missing_pkgs curl" ;;
      esac
    fi
    if ! has_cmd unzip; then
      missing_pkgs="$missing_pkgs unzip"
    fi
    if ! has_cmd bash; then
      missing_pkgs="$missing_pkgs bash"
    fi
  fi

  if [ -n "$missing_pkgs" ]; then
    # shellcheck disable=SC2086
    install_system_pkgs $missing_pkgs
  fi

  if has_cmd mpv; then
    ok "mpv disponível ($(command -v mpv))"
  else
    die "mpv não encontrado após instalação. Instale o mpv manualmente e tente novamente."
  fi

  # Install yt-dlp (prefer latest official standalone binary on Linux so YouTube extraction stays up to date).
  if has_cmd yt-dlp || [ -x "$BIN_DIR/yt-dlp" ]; then
    ytdlp_path="$(command -v yt-dlp 2>/dev/null || printf '%s' "$BIN_DIR/yt-dlp")"
    ok "yt-dlp disponível ($ytdlp_path)"
  else
    install_ytdlp
  fi

  # Install Bun if missing.
  if BUN_BIN="$(find_bun)"; then
    ok "Bun disponível ($("$BUN_BIN" --version))"
  else
    info "Instalando Bun..."
    curl -fsSL https://bun.sh/install | bash
    BUN_BIN="$(find_bun)" || die "Bun foi instalado, mas o binário não foi encontrado em ~/.bun/bin/bun."
    ok "Bun instalado ($("$BUN_BIN" --version))"
  fi
}

install_ytdlp() {
  mkdir -p "$BIN_DIR"
  ytdlp_asset=""

  if [ "$OS" = "Linux" ]; then
    case "$ARCH" in
      x86_64|amd64)   ytdlp_asset="yt-dlp_linux" ;;
      aarch64|arm64)  ytdlp_asset="yt-dlp_linux_aarch64" ;;
      armv7l|armv7*)  ytdlp_asset="yt-dlp_linux_armv7l" ;;
    esac
  elif [ "$OS" = "Darwin" ]; then
    if [ "$PKG_MANAGER" = "brew" ]; then
      install_system_pkgs yt-dlp
      ok "yt-dlp instalado via Homebrew"
      return 0
    fi
    ytdlp_asset="yt-dlp_macos"
  fi

  if [ -n "$ytdlp_asset" ]; then
    info "Baixando yt-dlp oficial ($ytdlp_asset)..."
    ytdlp_tmp="$TMP_DIR/yt-dlp"
    download_file "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytdlp_asset}" "$ytdlp_tmp"
    chmod +x "$ytdlp_tmp"
    mv "$ytdlp_tmp" "$BIN_DIR/yt-dlp"
    ok "yt-dlp instalado em $BIN_DIR/yt-dlp"
    return 0
  fi

  if has_cmd python3; then
    info "Baixando yt-dlp (zipimport)..."
    ytdlp_tmp="$TMP_DIR/yt-dlp"
    download_file "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" "$ytdlp_tmp"
    chmod +x "$ytdlp_tmp"
    mv "$ytdlp_tmp" "$BIN_DIR/yt-dlp"
    ok "yt-dlp instalado em $BIN_DIR/yt-dlp"
    return 0
  fi

  install_system_pkgs yt-dlp
  ok "yt-dlp instalado via $PKG_MANAGER"
}

fetch_source() {
  ensure_safe_dir "$INSTALL_DIR"
  mkdir -p "$(dirname "$INSTALL_DIR")"

  if has_cmd git; then
    if [ -d "$INSTALL_DIR/.git" ]; then
      info "Atualizando ytm-tui em $INSTALL_DIR..."
      git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF"
      git -C "$INSTALL_DIR" reset --hard FETCH_HEAD
      ok "Código atualizado ($REF)"
      return 0
    fi

    info "Baixando ytm-tui ($REF) via git..."
    stage_dir="$TMP_DIR/repo"
    git clone --depth 1 --branch "$REF" "$REPO_URL" "$stage_dir"
    rm -rf "$INSTALL_DIR"
    mv "$stage_dir" "$INSTALL_DIR"
    ok "Código baixado em $INSTALL_DIR"
    return 0
  fi

  if ! has_cmd tar; then
    die "É necessário git ou tar para baixar o ytm-tui."
  fi

  info "Baixando ytm-tui ($REF) via tarball..."
  archive_path="$TMP_DIR/ytm-tui.tar.gz"
  extract_dir="$TMP_DIR/extract"
  mkdir -p "$extract_dir"
  download_file "$TARBALL_URL" "$archive_path"
  tar -xzf "$archive_path" -C "$extract_dir"

  extracted_root=""
  for entry in "$extract_dir"/*; do
    if [ -d "$entry" ]; then
      extracted_root="$entry"
      break
    fi
  done
  [ -n "$extracted_root" ] || die "Não foi possível extrair o código do ytm-tui."

  rm -rf "$INSTALL_DIR"
  mv "$extracted_root" "$INSTALL_DIR"
  ok "Código extraído em $INSTALL_DIR"
}

install_js_deps() {
  BUN_BIN="$(find_bun)" || die "Bun não encontrado. Instale o Bun (https://bun.sh) ou rode sem --skip-deps."
  info "Instalando dependências com Bun..."
  if ! (cd "$INSTALL_DIR" && "$BUN_BIN" install --production --frozen-lockfile); then
    warn "Fallback para 'bun install --production' sem --frozen-lockfile..."
    (cd "$INSTALL_DIR" && "$BUN_BIN" install --production)
  fi
  ok "Dependências instaladas"
}

write_launcher() {
  mkdir -p "$BIN_DIR"
  launcher="$BIN_DIR/ytm-tui"
  q_install_dir="$(sh_quote "$INSTALL_DIR")"
  q_bin_dir="$(sh_quote "$BIN_DIR")"

  cat >"$launcher" <<EOF
#!/usr/bin/env sh
set -eu

INSTALL_DIR=$q_install_dir
BIN_DIR=$q_bin_dir

case ":\${PATH:-}:" in
  *":\$BIN_DIR:"*) ;;
  *) PATH="\$BIN_DIR:\${PATH:-}" ;;
esac

BUN_BIN=""
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="\$(command -v bun)"
elif [ -n "\${BUN_INSTALL:-}" ] && [ -x "\$BUN_INSTALL/bin/bun" ]; then
  BUN_BIN="\$BUN_INSTALL/bin/bun"
  PATH="\$BUN_INSTALL/bin:\$PATH"
elif [ -x "\$HOME/.bun/bin/bun" ]; then
  BUN_BIN="\$HOME/.bun/bin/bun"
  PATH="\$HOME/.bun/bin:\$PATH"
else
  printf 'ytm-tui: bun não encontrado. Reinstale com o install.sh ou adicione bun ao PATH.\n' >&2
  exit 1
fi

export PATH
exec "\$BUN_BIN" "\$INSTALL_DIR/src/index.ts" "\$@"
EOF

  chmod +x "$launcher"
  ok "Comando criado em $launcher"
}

print_next_steps() {
  printf '\n%bInstalação concluída!%b\n' "${C_GREEN}${C_BOLD}" "${C_RESET}"

  case ":${PATH:-}:" in
    *":$BIN_DIR:"*)
      printf '  Execute: %bytm-tui%b\n' "${C_BOLD}" "${C_RESET}"
      printf '  Ou já buscando uma música: %bytm-tui "daft punk get lucky"%b\n\n' "${C_BOLD}" "${C_RESET}"
      ;;
    *)
      shell_name="$(basename "${SHELL:-sh}")"
      warn "$BIN_DIR ainda não está no seu PATH atual."
      case "$shell_name" in
        fish)
          printf '  Adicione ao PATH com:\n'
          printf '    %bfish_add_path %s%b\n\n' "${C_BOLD}" "$BIN_DIR" "${C_RESET}"
          ;;
        zsh)
          printf '  Adicione ao ~/.zshrc:\n'
          printf '    %becho '\''export PATH="%s:$PATH"'\'' >> ~/.zshrc && source ~/.zshrc%b\n\n' "${C_BOLD}" "$BIN_DIR" "${C_RESET}"
          ;;
        *)
          printf '  Adicione ao ~/.bashrc (ou ~/.profile):\n'
          printf '    %becho '\''export PATH="%s:$PATH"'\'' >> ~/.bashrc && source ~/.bashrc%b\n\n' "${C_BOLD}" "$BIN_DIR" "${C_RESET}"
          ;;
      esac
      printf '  Para rodar agora mesmo:\n'
      printf '    %b%s/ytm-tui%b\n\n' "${C_BOLD}" "$BIN_DIR" "${C_RESET}"
      ;;
  esac
}

do_uninstall() {
  ensure_safe_dir "$INSTALL_DIR"
  info "Removendo ytm-tui..."

  if [ -e "$BIN_DIR/ytm-tui" ]; then
    rm -f "$BIN_DIR/ytm-tui"
    ok "Removido $BIN_DIR/ytm-tui"
  else
    warn "Executável não encontrado em $BIN_DIR/ytm-tui"
  fi

  if [ -d "$INSTALL_DIR" ]; then
    rm -rf "$INSTALL_DIR"
    ok "Removido $INSTALL_DIR"
  else
    warn "Diretório não encontrado em $INSTALL_DIR"
  fi

  if [ -f "$HOME/.ytm-tui.json" ] || [ -f "$HOME/.ytm-tui-auth.json" ]; then
    printf '\n%bNota:%b suas configurações e sessão foram preservadas:\n' "${C_DIM}" "${C_RESET}"
    [ -f "$HOME/.ytm-tui.json" ] && printf '  - %s\n' "$HOME/.ytm-tui.json"
    [ -f "$HOME/.ytm-tui-auth.json" ] && printf '  - %s\n' "$HOME/.ytm-tui-auth.json"
  fi

  printf '\n%bytm-tui removido.%b\n' "${C_GREEN}${C_BOLD}" "${C_RESET}"
}

main() {
  parse_args "$@"

  if [ "$ACTION" = "uninstall" ]; then
    do_uninstall
    exit 0
  fi

  detect_os
  TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t ytm-tui)"

  info "Instalando ytm-tui ($OS/$ARCH)..."
  ensure_dependencies
  fetch_source
  install_js_deps
  write_launcher
  print_next_steps
}

main "$@"
