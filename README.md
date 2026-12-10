<div align="center">

# `ytm-tui`

**Player minimalista de YouTube Music para o terminal**  
*Focado na capa do álbum, reativo ao áudio real e com sessão criptografada.*

[![Bun](https://img.shields.io/badge/Bun-1.3%2B-f9f1e1?logo=bun&logoColor=000)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=fff)](https://www.typescriptlang.org/)
[![OpenTUI](https://img.shields.io/badge/UI-OpenTUI-111118)](https://opentui.com)
[![Audio](https://img.shields.io/badge/Audio-mpv%20%2B%20yt--dlp-5b2c6f)](https://mpv.io/)
[![Security](https://img.shields.io/badge/Auth-AES--256--GCM%20%2B%20scrypt-2e7d32)](#conta-do-youtube-e-segurança)

<br /><br />

<img src="assets/preview.png" alt="ytm-tui tocando Hurt — NewJeans" width="820" />

*Captura real do app rodando com **Hurt — NewJeans** (capa em blocos de quadrante 2×2 e equalizador reativo ao áudio do `mpv`).*

</div>

---

## Destaques

- **Capa em pixels reais ou blocos de quadrante:** em terminais compatíveis com **Kitty** ou **Sixel** (Windows Terminal 1.22+, WezTerm, kitty, Ghostty, foot e VS Code), a capa estática é exibida com pixels reais; nos demais terminais (e durante transições), cada célula usa glifos de quadrante 2×2 (`▘▝▀▖▌▞▛▗▚▐▜▄▙▟█`) com as duas cores que melhor aproximam os 4 subpixels + leve aumento de nitidez (*unsharp mask*).
- **Reativo ao áudio de verdade:** o `mpv` roda com o filtro `astats` enviando níveis RMS e de pico por IPC, movimentando as barras do equalizador, o brilho e o halo em volta da capa com a cor de destaque extraída da própria arte.
- **Transições e animações em ASCII:** vinil giratório procedural enquanto carrega, dissolução com faíscas entre faixas, pausa em ASCII monocromático, efeito *decode* e *marquee* no título, além de 3 estilos visuais alternáveis com `v`.
- **Descoberta completa do YouTube Music:** busca rápida pela API web (`InnerTube / WEB_REMIX`, com fallback para `yt-dlp`), aba **Para você** (`i`) com mixes, playlists e "Músicas curtidas", e **rádio infinito** (`r`) que estende a fila automaticamente.
- **Login simples e sessão criptografada:** janela limpa e isolada do navegador (sem F12), importação direta do Firefox ou colagem de cURL/fetch/cookie — sempre salvo em disco com **AES-256-GCM**, chave no cofre do sistema operacional (`Bun.secrets`) e opção de **senha mestra (`scrypt`)**.

---

## Requisitos e Instalação

Você precisa de **[Bun](https://bun.sh)** (1.3.14+), **`mpv`** e **`yt-dlp`** no `PATH`.

### Windows (`winget`)
```powershell
winget install Oven-sh.Bun mpv-player.mpv-CI.MSVC yt-dlp.yt-dlp
```

### macOS (`Homebrew`)
```bash
brew install oven-sh/bun/bun mpv yt-dlp
```

### Linux (instalador rápido, sem `sudo`)
```bash
curl -fsSL https://diuliano.com/ytmusic/install.sh | sh
```

O instalador roda **100% no espaço do usuário (sem `sudo` e sem FUSE)**: se `mpv`, `yt-dlp` ou `Bun` ainda não estiverem instalados, ele baixa versões portáteis oficiais (`mpv` AnyLinux AppImage extraído, `yt-dlp` standalone e `Bun`), instala o projeto em `~/.local/share/ytm-tui` e cria o comando `ytm-tui` em `~/.local/bin/ytm-tui`.

Depois basta rodar:
```bash
ytm-tui                            # abre o player
ytm-tui "daft punk get lucky"      # busca e já toca o primeiro resultado
```

Para **atualizar**, rode o mesmo comando de instalação novamente. Para **desinstalar**:
```bash
curl -fsSL https://diuliano.com/ytmusic/install.sh | sh -s -- --uninstall
```

### Rodando a partir do código-fonte
```bash
bun install
bun start                          # abre o player
bun start "daft punk get lucky"    # busca e já toca o primeiro resultado
```

> Preferências de volume, estilo visual e rádio ficam salvas em `~/.ytm-tui.json`.

---

## Atalhos de Teclado

| Tecla | Ação |
| :--- | :--- |
| `espaço` | Tocar / pausar (abre a busca se nada estiver tocando) |
| `n` / `p` (ou `>` / `<`) | Próxima faixa / faixa anterior (ou reinicia se passou de 4s) |
| `←` / `→` | Voltar / avançar 10 segundos |
| `↑` / `↓` (ou `+` / `-`) | Aumentar / diminuir volume (até 130%) |
| `/` ou `s` | Buscar música, artista ou álbum (`enter` toca · `tab` põe na fila) |
| `i` | **Para você:** mixes, playlists, recomendações e curtidas (`enter` toca · `tab` põe na fila · `r` recarrega) |
| `f` | Ver fila (`enter` toca · `d` remove) |
| `c` | Conta do YouTube (entrar, proteger com senha, destravar, sair) |
| `v` | Alternar estilo visual: **capa** → **ascii colorido** → **ascii mono** |
| `r` | Ligar / desligar rádio infinito (`∞ rádio`) |
| `?` ou `h` | Abrir painel de atalhos |
| `q` ou `Ctrl+C` | Sair |

---

## Qualidade da Capa e Modos Visuais

| Estilo (`v`) | Como renderiza |
| :--- | :--- |
| **capa** | Pixels reais (Kitty / Sixel) quando estabilizada; blocos de quadrante 2×2 durante animações ou em terminais sem gráficos |
| **ascii colorido** | Caracteres por luminância coloridos com a paleta original da capa |
| **ascii mono** | Caracteres monocromáticos tingidos com a cor de destaque da capa |

Para desativar gráficos Kitty/Sixel e forçar apenas caracteres:
```bash
YTM_GRAPHICS=off bun start
```

---

## Conta do YouTube e Segurança

Aperte **`c`** para conectar sua conta e liberar recomendações personalizadas, mixes, rádio da conta e **Músicas curtidas**.

### Formas de entrar
1. **Fazer login pelo navegador (Chrome / Edge / Brave / Vivaldi / Chromium):** abre uma janela limpa com um perfil temporário isolado direto na tela oficial de login do Google / YouTube Music (sem flags de automação e sem mexer no seu perfil pessoal). Ao fechar a janela depois que o YouTube Music carregar, o app captura apenas os cookies de `youtube.com` / `music.youtube.com` via Chrome DevTools Protocol, sobrescreve os arquivos de cookie temporários e apaga o perfil temporário imediatamente.
2. **Importar sessão do Firefox (ou navegadores fora do Windows):** o `yt-dlp` lê os cookies em um diretório temporário privado, filtra apenas `youtube.com` e apaga o temporário em seguida.
3. **Colar manualmente:** em `music.youtube.com` logado, abra `F12 → Rede`, clique numa requisição `browse` e copie o valor de `cookie`, **"Copiar como cURL"** (cmd ou bash), **"Copiar como fetch"** ou um arquivo Netscape `cookies.txt`, e cole com `Ctrl+V`.

### Como sua sessão é protegida
O app **nunca** grava cookies em texto puro no disco:

- **Padrão — Cofre do sistema + AES-256-GCM:** `~/.ytm-tui-auth.json` armazena apenas um envelope autenticado (`AES-256-GCM` com IV aleatório de 96 bits e AAD). A chave aleatória de 256 bits fica no cofre nativo do sistema operacional via `Bun.secrets` (Gerenciador de Credenciais do Windows com `persist: "local"`, Keychain no macOS ou Secret Service no Linux). Sessões antigas em texto puro são migradas automaticamente na primeira leitura.
- **Opcional — Senha mestra (`scrypt` + AES-256-GCM):** em `c` → **"proteger sessão com senha"**, a chave é derivada em memória via `scrypt` (`N = 65536`, `r = 8`, `p = 1`) e qualquer chave anterior é removida do cofre do sistema. Nenhuma chave fica salva no computador — você digita a senha ao abrir o app.
- **Limites honestos:** a criptografia protege os arquivos em disco, backups e (com senha mestra) acesso local enquanto o app está fechado. Se houver malware ativo rodando no mesmo usuário *enquanto* o app está aberto e destravado, revogue a sessão nas configurações da sua Conta Google.
- **Sair da conta:** `c` → **"sair da conta"** sobrescreve e remove `~/.ytm-tui-auth.json` e apaga a chave do cofre do sistema. O download de áudio via `mpv`/`yt-dlp` continua anônimo para evitar bloqueios de conta.

---

## Arquitetura

```mermaid
flowchart LR
  Index["src/index.ts\nBootstrap e settings"] --> App["src/app.ts\nStage 30fps · painéis · animações"]
  App --> YTM["src/ytmusic.ts\nInnerTube WEB_REMIX + SAPISIDHASH"]
  App --> Player["src/player.ts\nIPC mpv + filtro astats + yt-dlp"]
  App --> Cover["src/cover.ts\nCrop 1:1 · Kitty/Sixel · quadrantes 2x2"]
  App --> Account["src/account.ts\nAES-256-GCM · Bun.secrets · scrypt · CDP"]
  Account --> Vault[("Cofre do SO\n+ ~/.ytm-tui-auth.json")]
```

| Módulo | Responsabilidade |
| :--- | :--- |
| [`src/index.ts`](src/index.ts) | Verifica `mpv` e `yt-dlp`, carrega preferências e sessão criptografada e inicia o renderer OpenTUI |
| [`src/app.ts`](src/app.ts) | Tela principal, fila, busca, "Para você", painel de conta, animações reativas ao áudio e renderização em células |
| [`src/ytmusic.ts`](src/ytmusic.ts) | Cliente InnerTube (`WEB_REMIX`) para busca, rádio, playlists, feed inicial e autenticação `SAPISIDHASH` |
| [`src/player.ts`](src/player.ts) | Controle do `mpv` por JSON IPC (named pipe no Windows / socket Unix) e leitura de RMS/Peak via `astats` |
| [`src/cover.ts`](src/cover.ts) | Download de capas em 1200px, recorte quadrado, extração da cor de destaque, quantização em quadrantes 2×2 e `NativeImage` |
| [`src/account.ts`](src/account.ts) | Criptografia `AES-256-GCM` (`Bun.secrets` / `scrypt`), login em janela isolada via CDP, `yt-dlp` e parser de cookies colados |
| [`src/util.ts`](src/util.ts) | Matemática, interpolação de cores, medição de largura Unicode (`fit`, `pad`, `wrap`) e formatação de tempo |

---

## Desenvolvimento e Testes

```bash
bun test                 # testes unitários e headless da interface (OpenTUI test renderer)
bun run typecheck        # verificação de tipos estrita (tsc --noEmit)
bun scripts/e2e.ts       # smoke test real: busca, capa e reprodução no mpv (volume 0)
bun scripts/bench.ts     # benchmark de tempo por frame em terminal 220x64
```
