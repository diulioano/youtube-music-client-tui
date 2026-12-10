#!/usr/bin/env sh
# ytm-tui rootless installer for Linux (and macOS) — no sudo required.
# Usage:
#   curl -fsSL https://diuliano.com/ytmusic/install.sh | sh
#   curl -fsSL https://diuliano.com/ytmusic/install.sh | sh -s -- --uninstall

set -eu

REPO="${YTM_REPO:-diulioano/youtube-music-client-tui}"
REF="${YTM_REF:-main}"
REPO_URL="${YTM_REPO_URL:-https://github.com/${REPO}.git}"
TARBALL_URL="${YTM_TARBALL_URL:-https://github.com/${REPO}/archive/${REF}.tar.gz}"
INSTALL_DIR="${YTM_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/ytm-tui}"
APP_DIR=""
VENDOR_DIR=""
VENDOR_BIN_DIR=""
BIN_DIR="${YTM_BIN_DIR:-$HOME/.local/bin}"
SKIP_DEPS="${YTM_SKIP_DEPS:-0}"
ACTION="install"
TMP_DIR=""
OS=""
ARCH=""
BUN_BIN=""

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
ytm-tui installer (sem sudo)

Uso:
  install.sh [opções]

Opções:
  --uninstall       Remove ytm-tui e dependências portáteis baixadas por ele
                    (mantém ~/.ytm-tui.json e ~/.ytm-tui-auth.json)
  --skip-deps       Não baixa mpv, yt-dlp ou Bun automaticamente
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

init_paths() {
  APP_DIR="$INSTALL_DIR/app"
  VENDOR_DIR="$INSTALL_DIR/vendor"
  VENDOR_BIN_DIR="$VENDOR_DIR/bin"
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

download_text() {
  if has_cmd curl; then
    curl -fsSL -H "User-Agent: ytm-tui-installer" "$1"
  elif has_cmd wget; then
    wget -qO- --header="User-Agent: ytm-tui-installer" "$1"
  else
    die "É necessário curl ou wget para baixar arquivos."
  fi
}

extract_zip() {
  zip_src="$1"
  zip_dst="$2"
  mkdir -p "$zip_dst"
  if has_cmd unzip; then
    unzip -qo "$zip_src" -d "$zip_dst"
  elif has_cmd python3; then
    python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$zip_src" "$zip_dst"
  elif has_cmd bsdtar; then
    bsdtar -xf "$zip_src" -C "$zip_dst"
  elif has_cmd 7z; then
    7z x -y "-o$zip_dst" "$zip_src" >/dev/null
  else
    return 1
  fi
}

find_bun() {
  if has_cmd bun; then
    command -v bun
  elif [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
    printf '%s\n' "$BUN_INSTALL/bin/bun"
  elif [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
  elif [ -x "$VENDOR_BIN_DIR/bun" ]; then
    printf '%s\n' "$VENDOR_BIN_DIR/bun"
  else
    return 1
  fi
}

is_musl() {
  if [ -e /etc/alpine-release ]; then
    return 0
  fi
  if has_cmd ldd && ldd --version 2>&1 | grep -qi musl; then
    return 0
  fi
  return 1
}

cpu_has_avx2() {
  [ -r /proc/cpuinfo ] && grep -qiE '(^|[[:space:]])avx2([[:space:]]|$)' /proc/cpuinfo
}

install_bun() {
  if BUN_BIN="$(find_bun)"; then
    ok "Bun disponível ($("$BUN_BIN" --version))"
    return 0
  fi

  # Prefer official installer when unzip + bash are already available (runs without sudo).
  if has_cmd curl && has_cmd unzip && has_cmd bash; then
    info "Instalando Bun (sem sudo)..."
    curl -fsSL https://bun.sh/install | bash
    if BUN_BIN="$(find_bun)"; then
      ok "Bun instalado ($("$BUN_BIN" --version))"
      return 0
    fi
  fi

  # Fallback: download Bun release zip directly and extract with python3/bsdtar/7z (no unzip/sudo needed).
  bun_target=""
  if [ "$OS" = "Linux" ]; then
    case "$ARCH" in
      x86_64|amd64)
        bun_target="bun-linux-x64"
        if is_musl; then bun_target="${bun_target}-musl"; fi
        if ! cpu_has_avx2; then bun_target="${bun_target}-baseline"; fi
        ;;
      aarch64|arm64)
        bun_target="bun-linux-aarch64"
        if is_musl; then bun_target="${bun_target}-musl"; fi
        ;;
    esac
  elif [ "$OS" = "Darwin" ]; then
    case "$ARCH" in
      arm64|aarch64) bun_target="bun-darwin-aarch64" ;;
      x86_64|amd64)  bun_target="bun-darwin-x64" ;;
    esac
  fi

  [ -n "$bun_target" ] || die "Arquitetura não suportada para download automático do Bun ($OS/$ARCH). Instale em https://bun.sh"

  info "Baixando Bun ($bun_target) sem sudo..."
  bun_zip="$TMP_DIR/${bun_target}.zip"
  bun_extract="$TMP_DIR/bun-extract"
  download_file "https://github.com/oven-sh/bun/releases/latest/download/${bun_target}.zip" "$bun_zip"
  extract_zip "$bun_zip" "$bun_extract" || die "Não foi possível extrair o Bun (precisa de unzip, python3 ou bsdtar)."

  bun_extracted="$(find "$bun_extract" -type f -name bun | head -n 1)"
  [ -n "$bun_extracted" ] || die "Binário 'bun' não encontrado no arquivo baixado."

  bun_home="${BUN_INSTALL:-$HOME/.bun}/bin"
  mkdir -p "$bun_home"
  chmod +x "$bun_extracted"
  mv "$bun_extracted" "$bun_home/bun"
  BUN_BIN="$bun_home/bun"
  ok "Bun instalado em $BUN_BIN ($("$BUN_BIN" --version))"
}

install_ytdlp() {
  if has_cmd yt-dlp; then
    ok "yt-dlp disponível ($(command -v yt-dlp))"
    return 0
  fi
  if [ -x "$VENDOR_BIN_DIR/yt-dlp" ]; then
    ok "yt-dlp disponível ($VENDOR_BIN_DIR/yt-dlp)"
    return 0
  fi
  if [ -x "$BIN_DIR/yt-dlp" ]; then
    ok "yt-dlp disponível ($BIN_DIR/yt-dlp)"
    return 0
  fi

  mkdir -p "$VENDOR_BIN_DIR"
  ytdlp_asset=""

  if [ "$OS" = "Linux" ]; then
    case "$ARCH" in
      x86_64|amd64)   ytdlp_asset="yt-dlp_linux" ;;
      aarch64|arm64)  ytdlp_asset="yt-dlp_linux_aarch64" ;;
      armv7l|armv7*)  ytdlp_asset="yt-dlp_linux_armv7l" ;;
    esac
  elif [ "$OS" = "Darwin" ]; then
    ytdlp_asset="yt-dlp_macos"
  fi

  ytdlp_tmp="$TMP_DIR/yt-dlp"
  if [ -n "$ytdlp_asset" ]; then
    info "Baixando yt-dlp oficial ($ytdlp_asset, sem sudo)..."
    download_file "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytdlp_asset}" "$ytdlp_tmp"
  elif has_cmd python3; then
    info "Baixando yt-dlp (zipimport, sem sudo)..."
    download_file "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" "$ytdlp_tmp"
  else
    die "Não há binário pré-compilado do yt-dlp para $OS/$ARCH e python3 não foi encontrado."
  fi

  chmod +x "$ytdlp_tmp"
  mv "$ytdlp_tmp" "$VENDOR_BIN_DIR/yt-dlp"
  ok "yt-dlp instalado em $VENDOR_BIN_DIR/yt-dlp"
}

resolve_mpv_appimage_url() {
  mpv_arch="$1"
  mpv_url=""

  # 1) Try GitHub API latest release.
  api_body="$(download_text "https://api.github.com/repos/pkgforge-dev/mpv-AppImage/releases/latest" 2>/dev/null || true)"
  if [ -n "$api_body" ]; then
    mpv_url="$(printf '%s\n' "$api_body" \
      | grep -o "https://github\.com/pkgforge-dev/mpv-AppImage/releases/download/[^\"]*anylinux-${mpv_arch}\.AppImage\"" \
      | head -n 1 \
      | sed 's/"$//')"
  fi

  # 2) Fallback without API rate limit via expanded_assets page.
  if [ -z "$mpv_url" ] && has_cmd curl; then
    latest_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/pkgforge-dev/mpv-AppImage/releases/latest" 2>/dev/null || true)"
    if [ -n "$latest_url" ]; then
      expanded_url="$(printf '%s' "$latest_url" | sed 's|/releases/tag/|/releases/expanded_assets/|')"
      html_body="$(download_text "$expanded_url" 2>/dev/null || true)"
      rel_path="$(printf '%s\n' "$html_body" \
        | grep -o "/pkgforge-dev/mpv-AppImage/releases/download/[^\"]*anylinux-${mpv_arch}\.AppImage\"" \
        | head -n 1 \
        | sed 's/"$//')"
      if [ -n "$rel_path" ]; then
        mpv_url="https://github.com${rel_path}"
      fi
    fi
  fi

  [ -n "$mpv_url" ] || return 1
  printf '%s\n' "$mpv_url"
}

install_mpv() {
  if has_cmd mpv; then
    ok "mpv disponível ($(command -v mpv))"
    return 0
  fi
  if [ -x "$VENDOR_BIN_DIR/mpv" ] && "$VENDOR_BIN_DIR/mpv" --version >/dev/null 2>&1; then
    ok "mpv portátil disponível ($VENDOR_BIN_DIR/mpv)"
    return 0
  fi

  if [ "$OS" = "Darwin" ]; then
    if has_cmd brew; then
      info "Instalando mpv via Homebrew (sem sudo)..."
      brew install mpv
      ok "mpv instalado via Homebrew"
      return 0
    fi
    die "mpv não encontrado. Instale via Homebrew: brew install mpv"
  fi

  mpv_arch=""
  case "$ARCH" in
    x86_64|amd64)  mpv_arch="x86_64" ;;
    aarch64|arm64) mpv_arch="aarch64" ;;
  esac
  [ -n "$mpv_arch" ] || die "Não há mpv portátil para $OS/$ARCH. Instale o mpv pelo gerenciador da sua distro."

  info "Baixando mpv portátil ($mpv_arch, sem sudo e sem FUSE)..."
  mpv_url="$(resolve_mpv_appimage_url "$mpv_arch")" || die "Não consegui descobrir a URL da última release do mpv portátil."
  mpv_appimage="$TMP_DIR/mpv.AppImage"
  download_file "$mpv_url" "$mpv_appimage"
  chmod +x "$mpv_appimage"

  mkdir -p "$VENDOR_DIR" "$VENDOR_BIN_DIR"
  mpv_extract_parent="$TMP_DIR/mpv-extract"
  mkdir -p "$mpv_extract_parent"

  # Extract once so startup is instant and works without FUSE (WSL, containers, etc.).
  if (cd "$mpv_extract_parent" && "$mpv_appimage" --appimage-extract >/dev/null 2>&1); then
    mpv_extracted=""
    if [ -d "$mpv_extract_parent/squashfs-root" ]; then
      mpv_extracted="$mpv_extract_parent/squashfs-root"
    else
      for d in "$mpv_extract_parent"/*; do
        if [ -d "$d" ] && [ -x "$d/AppRun" ]; then
          mpv_extracted="$d"
          break
        fi
      done
    fi

    if [ -n "$mpv_extracted" ] && [ -x "$mpv_extracted/AppRun" ]; then
      # Remove interactive self-updater and bundled yt-dlp downloader hooks.
      rm -f "$mpv_extracted/bin/"*self-updater*.hook "$mpv_extracted/bin/"*get-yt-dlp*.hook
      rm -rf "$VENDOR_DIR/mpv"
      mv "$mpv_extracted" "$VENDOR_DIR/mpv"

      q_mpv_apprun="$(sh_quote "$VENDOR_DIR/mpv/AppRun")"
      cat >"$VENDOR_BIN_DIR/mpv" <<EOF
#!/usr/bin/env sh
exec $q_mpv_apprun "\$@"
EOF
      chmod +x "$VENDOR_BIN_DIR/mpv"

      if "$VENDOR_BIN_DIR/mpv" --version >/dev/null 2>&1; then
        ok "mpv portátil instalado em $VENDOR_DIR/mpv"
        return 0
      fi
    fi
  fi

  # Fallback: run the uruntime AppImage directly with extract-and-run.
  warn "Extração estática falhou; configurando mpv AppImage com URUNTIME_EXTRACT=1..."
  rm -rf "$VENDOR_DIR/mpv"
  mv "$mpv_appimage" "$VENDOR_DIR/mpv.AppImage"
  q_mpv_img="$(sh_quote "$VENDOR_DIR/mpv.AppImage")"
  cat >"$VENDOR_BIN_DIR/mpv" <<EOF
#!/usr/bin/env sh
URUNTIME_EXTRACT=1 exec $q_mpv_img "\$@"
EOF
  chmod +x "$VENDOR_BIN_DIR/mpv"
  ok "mpv portátil instalado em $VENDOR_DIR/mpv.AppImage"
}

ensure_dependencies() {
  if [ "$SKIP_DEPS" = "1" ]; then
    warn "Pulando instalação automática de dependências (--skip-deps)."
    return 0
  fi

  install_mpv
  install_ytdlp
  install_bun
}

fetch_source() {
  ensure_safe_dir "$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"

  # Migrate legacy layout where repo lived directly at $INSTALL_DIR instead of $INSTALL_DIR/app.
  if [ ! -d "$APP_DIR" ] && [ -f "$INSTALL_DIR/package.json" ] && [ -d "$INSTALL_DIR/src" ]; then
    warn "Migrando instalação anterior para $APP_DIR..."
    migrate_stage="$TMP_DIR/legacy-app"
    mkdir -p "$migrate_stage"
    for item in "$INSTALL_DIR"/* "$INSTALL_DIR"/.[!.]* "$INSTALL_DIR"/..?*; do
      [ -e "$item" ] || continue
      base="$(basename "$item")"
      [ "$base" = "vendor" ] && continue
      mv "$item" "$migrate_stage/"
    done
    mv "$migrate_stage" "$APP_DIR"
  fi

  if has_cmd git; then
    if [ -d "$APP_DIR/.git" ]; then
      info "Atualizando ytm-tui em $APP_DIR..."
      git -C "$APP_DIR" fetch --depth 1 origin "$REF"
      git -C "$APP_DIR" reset --hard FETCH_HEAD
      ok "Código atualizado ($REF)"
      return 0
    fi

    info "Baixando ytm-tui ($REF) via git..."
    stage_dir="$TMP_DIR/repo"
    git clone --depth 1 --branch "$REF" "$REPO_URL" "$stage_dir"
    rm -rf "$APP_DIR"
    mv "$stage_dir" "$APP_DIR"
    ok "Código baixado em $APP_DIR"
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

  rm -rf "$APP_DIR"
  mv "$extracted_root" "$APP_DIR"
  ok "Código extraído em $APP_DIR"
}

install_js_deps() {
  BUN_BIN="$(find_bun)" || die "Bun não encontrado. Instale o Bun (https://bun.sh) ou rode sem --skip-deps."
  info "Instalando dependências com Bun..."
  if ! (cd "$APP_DIR" && "$BUN_BIN" install --production --frozen-lockfile); then
    warn "Fallback para 'bun install --production' sem --frozen-lockfile..."
    (cd "$APP_DIR" && "$BUN_BIN" install --production)
  fi
  ok "Dependências instaladas"
}

write_launcher() {
  mkdir -p "$BIN_DIR"
  launcher="$BIN_DIR/ytm-tui"
  q_app_dir="$(sh_quote "$APP_DIR")"
  q_vendor_bin_dir="$(sh_quote "$VENDOR_BIN_DIR")"
  q_bin_dir="$(sh_quote "$BIN_DIR")"

  cat >"$launcher" <<EOF
#!/usr/bin/env sh
set -eu

APP_DIR=$q_app_dir
VENDOR_BIN_DIR=$q_vendor_bin_dir
BIN_DIR=$q_bin_dir

case ":\${PATH:-}:" in
  *":\$BIN_DIR:"*) ;;
  *) PATH="\$BIN_DIR:\${PATH:-}" ;;
esac

if [ -d "\$VENDOR_BIN_DIR" ]; then
  case ":\${PATH:-}:" in
    *":\$VENDOR_BIN_DIR:"*) ;;
    *) PATH="\${PATH:-}:\$VENDOR_BIN_DIR" ;;
  esac
fi

BUN_BIN=""
if command -v bun >/dev/null 2>&1; then
  BUN_BIN="\$(command -v bun)"
elif [ -n "\${BUN_INSTALL:-}" ] && [ -x "\$BUN_INSTALL/bin/bun" ]; then
  BUN_BIN="\$BUN_INSTALL/bin/bun"
  PATH="\$BUN_INSTALL/bin:\$PATH"
elif [ -x "\$HOME/.bun/bin/bun" ]; then
  BUN_BIN="\$HOME/.bun/bin/bun"
  PATH="\$HOME/.bun/bin:\$PATH"
elif [ -x "\$VENDOR_BIN_DIR/bun" ]; then
  BUN_BIN="\$VENDOR_BIN_DIR/bun"
else
  printf 'ytm-tui: bun não encontrado. Reinstale com o install.sh ou adicione bun ao PATH.\n' >&2
  exit 1
fi

export PATH
exec "\$BUN_BIN" "\$APP_DIR/src/index.ts" "\$@"
EOF

  chmod +x "$launcher"
  ok "Comando criado em $launcher"
}

print_next_steps() {
  printf '\n%bInstalação concluída (sem sudo)!%b\n' "${C_GREEN}${C_BOLD}" "${C_RESET}"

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
  init_paths

  if [ "$ACTION" = "uninstall" ]; then
    do_uninstall
    exit 0
  fi

  detect_os
  TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t ytm-tui)"

  info "Instalando ytm-tui ($OS/$ARCH, sem sudo)..."
  ensure_dependencies
  fetch_source
  install_js_deps
  write_launcher
  print_next_steps
}

main "$@"
