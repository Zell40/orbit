import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { getTheme, hydrateTheme, useThemeStore } from './themes'
import { applyConfigDefaultLang } from './core/i18n'
import { applySeo } from './core/seo.ts'
import './index.css'
// Alternate themes, loaded after the base so their [data-theme] rules win.
import './themes/dark.css'
import './themes/orbit.css'
import './themes/yomirc.css'
import { initViewport } from './ui/viewport.ts'
import { registerAppUpdates } from './ui/appUpdate.ts'
import { loadConfig, getConfig } from './core/config.ts'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import type { Handoff } from './core/handoff'

// Track the visual viewport so the layout shrinks above the on-screen keyboard.
initViewport()

// iOS only applies :active tap-feedback styles when a touch listener exists, so
// register an empty one — enables the native press effect across all tappables.
document.addEventListener('touchstart', () => {}, { passive: true })

void import('./lib/register-identify').then((m) => m.installIdentifiedAccountListener())

// Coordinated sign-out. Logging out on the parent website (any same-origin tab)
// writes an `orbit-logout` beacon to localStorage; if this tab holds an IDENTIFIED
// primary session, drop it too — so signing out means signed out everywhere in
// this browser, not just on the site. Legacy `tchatou-logout` is still honoured.
// A guest session and any other IRC networks the user added are left untouched.
window.addEventListener('storage', (e) => {
  if ((e.key !== 'orbit-logout' && e.key !== 'tchatou-logout') || !e.newValue) return
  void (async () => {
    const { useChat } = await import('./core/store')
    if (!useChat.getState().account) return // guest here — nothing to sign out
    try { useChat.getState().client?.disconnect('Déconnexion depuis le site') } catch { /* ignore */ }
    try { (await import('./core/resume')).clearResume() } catch { /* ignore */ }
    location.reload()
  })()
})

// The PWA manifest is the STATIC /app/manifest.webmanifest linked in index.html.
// (We used to re-serve a localized copy as a blob: URL, but a manifest's scope /
// start_url must sit within the manifest URL's own directory — a blob: URL has no
// /app/ directory, so the browser rejected scope/start_url and the manifest broke.
// A deployer localizes/re-brands by editing the static file.)

// A retro Win98-style tab icon for the yomirc skins: a beveled silver tile with
// a navy #, so the classic theme gets a matching classic favicon.
const MIRC_FAVICON = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32">'
  + '<rect width="32" height="32" fill="#c0c0c0"/>'
  + '<path d="M0 0h32v2H2v30H0z" fill="#fff"/><path d="M32 0v32H0v-2h30V0z" fill="#808080"/>'
  + '<rect x="3" y="3" width="26" height="6" fill="#000080"/>'          // caption bar
  + '<rect x="3" y="9" width="26" height="20" fill="#fff"/>'            // white log
  + '<rect x="5" y="12" width="15" height="2" fill="#009300"/>'         // green line
  + '<rect x="5" y="16" width="21" height="2" fill="#00007f"/>'         // blue line
  + '<rect x="5" y="20" width="11" height="2" fill="#ff0000"/>'         // red line
  + '<rect x="5" y="24" width="18" height="2" fill="#7f7f7f"/></svg>')  // grey line

// Browser tab icon: the retro favicon under yomirc, else the configured brand
// icon (index.html ships a static default for the pre-JS paint).
function applyBrandIcon() {
  try {
    const accent = getConfig().branding?.accent
    if (accent) document.documentElement.style.setProperty('--accent', accent) // config accent token
    let link = document.querySelector('link[rel="icon"]') as HTMLLinkElement | null
    if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link) }
    const mirc = getTheme().startsWith('yomirc')
    if (mirc) link.type = 'image/svg+xml'; else link.removeAttribute('type')
    const icon = mirc ? MIRC_FAVICON : getConfig().branding?.icon
    if (icon) link.href = icon
    const name = getConfig().branding?.name
    const m = document.querySelector('meta[name="apple-mobile-web-app-title"]')
    if (m && name) m.setAttribute('content', name) // iOS home-screen title
  } catch { /* keep the static favicon */ }
}
// Swap the favicon when the theme changes (into or out of yomirc).
useThemeStore.subscribe((s, prev) => { if (s.theme !== prev.theme) applyBrandIcon() })

// Resolve the session (site handoff / resume) and start connecting.
//
// This runs AFTER the first render on purpose: it talks to the network (keycard
// mint, GECOS lookup) and used to sit between config and createRoot, so the page
// stayed blank for as long as those requests took. The store is already marked
// `autoConnecting` by the caller when a connect is expected, so the first paint
// is the boot splash and this just fills it in.
async function startSession(handoff: Handoff | null): Promise<void> {
  const params = new URLSearchParams(window.location.search)
  const nick = params.get('nick')?.trim()
  const { useChat } = await import('./core/store')
  const cfg = getConfig()
  // Nothing connected: drop the optimistic splash and show the join form.
  const giveUp = () => useChat.setState({ autoConnecting: false })
  // After an auto-connect, drop the entry params from the address bar so a later
  // reload/reopen is param-less and resumes cleanly (the branch below).
  const cleanUrl = () => { try { history.replaceState(null, '', window.location.pathname) } catch { /* ignore */ } }
  if (handoff && nick && handoff.bouncer) {
    const bouncerUrl = (cfg.server.bouncerUrl || '').trim()
    const channels = (params.get('channel') || '')
      .split(',').map((c) => c.trim()).filter(Boolean)
    if (handoff.password && bouncerUrl) {
      const { bouncerConnectOpts, saveBouncerSession, markSiteBouncerAttempt } = await import('./core/bouncer')
      const zncUser = handoff.password.split(':')[0] || ''
      markSiteBouncerAttempt(zncUser)
      saveBouncerSession(bouncerUrl, nick, handoff.password)
      useChat.setState({ autoConnecting: true })
      useChat.getState().connect(bouncerConnectOpts({
        url: bouncerUrl,
        nick,
        serverPassword: handoff.password,
        channels,
        realname: handoff.realname,
        fromSite: true,
      }))
      cleanUrl()
    } else {
      giveUp() // bouncer handoff without a password / configured gateway
    }
  } else if (handoff && nick) {
    const channels = (params.get('channel') || cfg.startup.channels.join(','))
      .split(',').map((c) => c.trim()).filter(Boolean)
    useChat.setState({ autoConnecting: true })
    // A handoff password is a single-use keycard/JWT. With features.saslOauthBearer
    // the store upgrades it to SASL OAUTHBEARER; otherwise PLAIN.
    useChat.getState().connect({
      url: cfg.server.url,
      nick,
      password: handoff.password,
      keycard: true,
      saslAuthzid: handoff.account || nick,
      realname: handoff.realname,
      channels,
      fromSite: true,
    })
    cleanUrl()
  } else if (cfg.features.sessionResume) {
    // No fresh site entry — resume the last session (opt-in). MonIdentité
    // mints a JWT from the handoff cookie; a classic NickServ login reuses
    // the password parked in sessionStorage (this tab). A guest reconnects
    // under the same nick.
    const { loadResume, mintChatResumeRetry, loadSaslResume, resumeConnectChannels, saslMatchesResume } = await import('./core/resume')
    const { fetchProfileGecos } = await import('./platform/profile-gecos')
    const resume = loadResume()
    if (resume?.bouncer) {
      // Never auto-connect a bouncer session: ZNC treats rapid reconnects
      // (reload, failed handshake retry) as connection flood. The join form
      // keeps the nick and the bouncer toggle; the user clicks Connect.
      giveUp()
    } else {
      const paramChannels = (params.get('channel') || '')
        .split(',').map((c) => c.trim()).filter(Boolean)
      let password: string | undefined
      let keycard = false
      let fromSite = false
      let resumeNick = nick || resume?.nick || ''
      let resumeAccount = resume?.account || ''
      let resumeRealname = resume?.realname
      const sasl = loadSaslResume()
      let go = !!(resume && !resume.account && !nick) // guests reconnect unconditionally
      // Classic Orbit join-form password first: it lives in this tab's
      // sessionStorage, so a MonIdentité mint (which answers no_session here)
      // must not block it — and a nick that drifted after connect must not
      // either (see saslMatchesResume).
      if (sasl && saslMatchesResume(sasl, resume, nick)) {
        password = sasl.password
        keycard = false
        fromSite = false
        resumeNick = resumeNick || sasl.nick
        resumeAccount = resumeAccount || sasl.account || sasl.nick
        go = true
      } else {
        try {
          // Site keycard: only path for a member with no parked password.
          // Retry while unreachable; a firm no_session falls through to the join form.
          const mint = await mintChatResumeRetry({ attempts: resume?.account ? 3 : 1 })
          if (mint.ok && (!nick || nick.toLowerCase() === mint.card.nick.toLowerCase())) {
            password = mint.card.keycard
            keycard = true
            fromSite = true
            resumeNick = mint.card.nick
            if (mint.card.account) resumeAccount = mint.card.account
            if (mint.card.realname) resumeRealname = mint.card.realname
            go = true
          }
        } catch { /* offline / timeout / no endpoint → join form below */ }
      }
      if (go && resumeNick && password && !resumeRealname) {
        try {
          resumeRealname = await fetchProfileGecos(resumeAccount || resumeNick)
        } catch { /* USER still waits on resolveRealname */ }
      }
      if (go && resumeNick) {
        useChat.setState({ autoConnecting: true })
        useChat.getState().connect({
          url: resume?.url || cfg.server.url,
          nick: resumeNick,
          password,
          keycard,
          ...(password ? { saslAuthzid: resumeAccount || resumeNick } : {}),
          realname: resumeRealname,
          channels: paramChannels.length
            ? paramChannels
            : resumeConnectChannels(resume?.channels, resume?.active, cfg.startup.channels),
          ...(resume?.queries?.length ? { queries: resume.queries } : {}),
          ...(fromSite ? { fromSite: true } : {}),
        })
        cleanUrl()
      } else {
        giveUp() // no keycard, no parked SASL password — join form
      }
    }
  } else {
    giveUp()
  }
}

// Load runtime config.json FIRST, then import App (so the store initialises with
// the resolved config). Keeps the client fully re-pointable/re-brandable without
// a rebuild.
loadConfig().then(async () => {
  hydrateTheme() // first-time visitors adopt the config default now config is loaded
  applyConfigDefaultLang(getConfig().defaults.lang) // honour a config-pinned default language
  applyBrandIcon()        // browser tab favicon follows config.branding.icon
  applySeo()              // <head> description + OG/Twitter/canonical/JSON-LD from config
  const cfg = getConfig()
  const { default: App } = await import('./App.tsx') // also creates the store
  // Plugin subsystem: publish window.Orbit, bridge app/IRC events onto the bus,
  // then load operator-listed plugins from config. After the store exists,
  // before render (the boot splash tracks plugin load progress, so the registry
  // has to know how many are coming).
  const { initPlugins } = await import('./modules')
  initPlugins()

  // Decide the first paint BEFORE rendering. Every signal here is synchronous
  // (session/localStorage), so reading them is free — but knowing a connect is
  // coming means the first frame is the boot splash instead of a flash of the
  // join form. startSession() clears the flag if it ends up not connecting.
  const { useChat } = await import('./core/store')
  const { takeHandoff } = await import('./core/handoff')
  const { loadResume, loadSaslResume } = await import('./core/resume')
  const handoff = takeHandoff() // one-shot marker: read it exactly once
  // A bouncer session is never auto-reconnected (ZNC treats it as a flood), so
  // it isn't a reason to hold back the join form.
  const resume = cfg.features.sessionResume ? loadResume() : null
  const resumable = cfg.features.sessionResume
    && (!!loadSaslResume() || (!!resume && !resume.bouncer))
  const nickParam = new URLSearchParams(window.location.search).get('nick')?.trim()
  if ((handoff && nickParam) || resumable) useChat.setState({ autoConnecting: true })

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </StrictMode>,
  )

  // Everything below is deliberately off the first-paint path, so these two load
  // as their own chunks rather than riding along in the boot bundle.
  void import('./core/ga.ts').then((m) => m.initGa())        // Consent Mode v2: gtag loads denied-by-default; restores a prior grant, banner/settings flip it
  void import('./core/webmcp.ts').then((m) => m.initWebMcp()) // expose chat tools to AI agents (WebMCP) where supported

  // Core sandboxed features the app ships itself (isolated + capability-gated),
  // mounted by core — no config.json entry needed.
  void import('./modules/sandbox/builtins').then((m) => m.mountBuiltins())

  // Multi-network: reconnect any extra networks the user had before a reload.
  if (cfg.features.multiNetwork) {
    void import('./core/networks').then((m) => m.restoreNetworks()).catch(() => { /* ignore */ })
  }

  void startSession(handoff)
})

// PWA: register the service worker (installable, offline app shell, web push).
// A new deploy applies on the next manual refresh/reopen — no auto-reload.
registerAppUpdates()
