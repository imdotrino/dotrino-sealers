/**
 * index.js — el testigo: recibe eslabones por el PROXIO y los publica en el repo.
 *
 * POR QUÉ ESCUCHA EN EL PROXIO Y NO EN UN PUERTO. El servicio ya tiene una identidad del
 * ecosistema, así que recibir por ahí no abre ningún puerto, no expone ninguna URL, y no
 * hay CORS ni rate-limit de HTTP que diseñar. Es transporte prestado, nada más.
 *
 * POR QUÉ NO ES UN `startRemoteAgent`, que sería lo obvio: un agente remoto verifica al
 * cliente contra SU PROPIA cuenta (`verifyChain({ trustedIssuer: master })`), así que solo
 * los aparatos de Dotrino podrían depositar. Aquí hace falta lo contrario — **publicar
 * puede cualquiera**. Y no es descuido: un eslabón se verifica solo contra el génesis de su
 * identidad, así que depositarlo no es un privilegio sino un favor. Eso es justo lo que
 * permite que, si tu bóveda estaba apagada cuando tocaba, lo deposite después otro aparato
 * tuyo o incluso quien te verificó.
 *
 * Y POR ESO TAMPOCO SE SELLA el mensaje (§4.1 pide sellar los dirigidos): lo que viaja va a
 * acabar en un repo PÚBLICO, que es su propósito — mismo caso que los canales
 * `publish`/`list`, exentos por la misma razón. Sellarlo además obligaría a conocer la
 * llave de cifrado del testigo, que es exactamente la barrera que aquí no debe existir.
 *
 * LO QUE ESTE SERVICIO NO PUEDE HACER: mentir. No inventa cadenas ni pisa las que hay (el
 * repo es append-only por construcción, ver `github.js`). Lo peor que puede hacer un
 * registro comprometido es CALLARSE, y contra eso la defensa no es confiar más en él: es
 * que haya varios y se puedan comparar. Por eso el repo es público — un `git clone` te
 * convierte en testigo.
 */
import { validateChain } from './validate.js'
import { createGitHub, AlreadyExists } from './github.js'

export const OP = 'sealers.publish'

/**
 * EL CANAL DONDE SE ANUNCIA. Que una bóveda sepa a qué pubkey mandar su eslabón no puede
 * resolverse quemando la pubkey del testigo en el código (dueño, 2026-08-31: «¿no me puedes
 * quemar un device en el código?»): re-enrolarlo se la cambia, y todo lo que la tuviera
 * apuntada se quedaría hablando con una dirección muerta — es lo mismo que ya pasó con el
 * `nodeId` del proxio.
 *
 * Lo que no cambia nunca es la IDENTIDAD. Así que el testigo se anuncia aquí con su cert, y
 * quien lo busca acepta al que traiga un cert emitido por la identidad que sí está en su
 * código. Re-enrolarlo da un cert nuevo de la misma identidad y sigue solo; revocarlo lo
 * deja fuera del acta y su anuncio deja de valer.
 */
export const CHANNEL = 'dotrino.sealers'

/**
 * «¿QUIÉN ERES?» — el paso que hace útil al canal.
 *
 * `list` del proxio devuelve TOKENS y nada más: el `extraData` del `publish` no vuelve
 * (comprobado contra el servidor, no supuesto — la primera versión buscaba el cert dentro
 * de la entrada del canal y no encontraba a nadie jamás). Así que el canal dice *dónde
 * mirar* y esta operación dice *quién es*: contesta con el cert, y quien pregunta comprueba
 * que lo emitió la identidad que lleva en su código.
 *
 * Sale mejor que meterlo en el anuncio: el cert llega fresco del propio testigo, y no de
 * una entrada de canal que pudo quedarse vieja.
 */
export const WHOIS = 'sealers.whois'

/**
 * CUOTA POR REMITENTE. No protege el registro —lo publicado se verifica solo— sino el
 * trabajo: comprobar firmas cuesta CPU y escribir cuesta cuota de la API de GitHub. Una
 * cuenta legítima deposita una vez cada muchos meses, así que esto no le roza.
 */
export const QUOTA = { windowMs: 60_000, perWindow: 20 }

/**
 * Lo que contesta el testigo a una petición.
 * @typedef {object} SealersReply
 * @property {boolean} ok
 * @property {string} [op]
 * @property {string} [code]
 * @property {string} [error]
 * @property {unknown} [cert]          `sealers.whois`: el cert de este aparato
 * @property {string} [id]
 * @property {number} [seq]
 * @property {string[]} [written]
 * @property {string[]} [alreadyPresent]
 */

/**
 * @typedef {object} SealersOptions
 * @property {string} [token]     token de GitHub (sale del cajón del vault)
 * @property {string} [repo]      owner/nombre del repo del registro
 * @property {string} [branch]
 * @property {string} [dir]       carpeta del enlace de este aparato
 * @property {string} [proxyUrl]
 * @property {(...args: unknown[]) => void} [log]
 * @property {import('./github.js').GitHubRegistry} [github]  para probar sin GitHub
 * @property {SealersLink} [link]
 * @property {boolean} [agent]    `false`: sin transporte, solo `handle`
 */

/**
 * @typedef {object} SealersService
 * @property {(msg: any, who?: string) => Promise<SealersReply>} handle
 *   `msg` es lo que llegó por la red, sin comprobar: `handle` mira su `op` antes de usarlo.
 * @property {() => Promise<void>} close
 * @property {import('@dotrino/proxy-client').WebSocketProxyClient} [client]
 * @property {string} [id]
 * @property {string} [pubkey]
 */

/**
 * @param {SealersOptions} [o]
 * @returns {Promise<SealersService>}
 */
export function startSealersService ({
  token, repo, branch = 'main', dir, proxyUrl, log = console.log, github, link, agent = true
} = {}) {
  const gh = github || createGitHub({ token, repo, branch })
  /** @type {Map<string, number[]>} */
  const seen = new Map()

  /** ¿Este remitente pasó de la cuota? Se dice en el log: un límite callado miente. */
  /** @param {string} who */
  function withinQuota (who) {
    const now = Date.now()
    const t = (seen.get(who) || []).filter((x) => now - x < QUOTA.windowMs)
    if (t.length >= QUOTA.perWindow) {
      log(`[sealers] rate-limited ${String(who).slice(0, 8)}: ${t.length} requests in the last minute`)
      seen.set(who, t)
      return false
    }
    t.push(now)
    seen.set(who, t)
    return true
  }

  /** Atiende una petición. Separado del transporte para poder probarlo sin red. */
  /**
   * @param {any} msg
   * @param {string} [who]
   * @returns {Promise<SealersReply>}
   */
  async function handle (msg, who = 'anon') {
    if (msg?.op === WHOIS) return { ok: true, op: WHOIS + '.result', cert: link?.cert || null }
    if (msg?.op !== OP) return { ok: false, code: 'unknown-op', error: 'unknown op' }
    if (!withinQuota(who)) return { ok: false, code: 'rate-limited', error: 'too many requests, try again in a minute' }

    const v = await validateChain(msg.chain)
    if (!v.ok) {
      log(`[sealers] rejected: ${v.error}`)
      return { ok: false, code: v.code, error: v.error }
    }
    const written = []
    const already = []
    for (const a of v.files) {
      try {
        // Se mira antes de escribir para poder contestar «ya estaba» en vez de un error:
        // publicar dos veces el mismo eslabón no es fallo de nadie, y va a pasar —
        // publica la cuenta y publica quien la verifica.
        if (await gh.exists(a.path)) { already.push(a.path); continue }
        await gh.create(a.path, a.content, `${v.id.slice(0, 8)}: eslabón ${/** @type {string} */ (a.path.split('/').pop()).replace('.json', '')}`)
        written.push(a.path)
      } catch (e) {
        if (e instanceof AlreadyExists) { already.push(a.path); continue }
        const why = /** @type {Error} */ (e).message
        log(`[sealers] could not write ${a.path}: ${why}`)
        return { ok: false, code: 'publish-failed', error: 'could not publish: ' + why }
      }
    }
    log(`[sealers] ${v.id.slice(0, 8)} seq ${v.seq}: ${written.length} new, ${already.length} already present`)
    return { ok: true, id: v.id, seq: v.seq, written, alreadyPresent: already }
  }

  // `agent: false` deja el servicio sin transporte, solo con `atender`. Es como se prueba
  // lo que decide qué se escribe sin depender de una red ni de GitHub — que es justo la
  // parte que no puede fallar.
  if (!agent) return Promise.resolve({ handle, close: async () => {} })

  return (async () => {
    const { installNodeGlobals } = await import('@dotrino/remote-agent/node-globals')
    // Sin esto el proxy-client no encuentra dónde guardar su llave de transporte y ESTRENA
    // una en cada arranque: el testigo cambiaría de identidad cada vez que se reinicia.
    installNodeGlobals(dir)

    const { getWebSocketProxyClient } = await import('@dotrino/proxy-client')
    const { signWithDevice, pubkeyId } = await import('@dotrino/identity/capabilities')
    const url = proxyUrl || link?.proxy || 'wss://proxy.dotrino.com'
    // QUIÉN PUEDE HACERLE NEGOCIAR UN CANAL DIRECTO AL TESTIGO: solo quien le pidió algo hace
    // poco. Negociar arranca DTLS/ICE/SCTP, código que parsea red no confiable, en el proceso
    // que tiene la llave del aparato y el token de GitHub; eso no lo dispara cualquiera que
    // conozca el token. El testigo solo contesta, así que no le hace falta nadie más.
    /** @type {Map<string, number>} */
    const askedBy = new Map()
    const DIRECT_WINDOW_MS = 10 * 60 * 1000
    /** @param {string} token */
    const recentlyAsked = (token) => {
      const at = askedBy.get(token)
      return at !== undefined && Date.now() - at < DIRECT_WINDOW_MS
    }
    // LA ESCALERA DE TRANSPORTE COMPLETA (CLAUDE.md, regla dura 2026-12-08): WebRTC encendido
    // (en Node lo pone `@dotrino/webrtc`), Bluetooth y red local. Donde no hay con qué (BlueZ
    // solo en Linux), el pilar sigue sin ellos.
    const client = getWebSocketProxyClient({
      url, autoReconnect: true, maxReconnectAttempts: 100000, reconnectDelay: 4000,
      acceptDirectFrom: recentlyAsked,
      bluetooth: true, lan: true
    })
    // EL TURN Y EL BUZÓN DEL PERFIL, del cajón `transport` de la bóveda, abierto con la llave de
    // cifrado del enlace (como remote-agent). Sin enlace enrolado no hay perfil del que sacarlo.
    if (link?.cert && link?.iss) {
      const { identityFromLink } = await import('@dotrino/remote-agent/link')
      const transport = identityFromLink(link, { dir }).transport
      if (transport) client.setTransport(transport)
    }
    await client.connect()

    // IDENTIFICARSE bajo la llave del aparato: así el testigo tiene SIEMPRE la misma
    // pubkey —la que la gente pone en su configuración— y le llega lo que le manden por
    // ella, incluso lo que se envió mientras estaba caído (cola de 24 h del proxio).
    const device = link?.device
    const identify = async () => {
      if (!device || !client.token) return
      // El sobre lo arma el pilar (`identifyAs`), que le pone el destinatario.
      await client.identifyAs({ publickey: device.publickey, sign: (d) => signWithDevice({ privateJwk: device.privateJwk, data: d }) })
    }
    await identify()
    client.on('token', () => { identify().catch(() => {}) })

    client.on('message', (from, payload) => {
      if (payload?.op !== OP && payload?.op !== WHOIS) return
      askedBy.set(from, Date.now())
      if (askedBy.size > 1000) for (const [t, at] of askedBy) if (Date.now() - at >= DIRECT_WINDOW_MS) askedBy.delete(t)
      // Nunca se cae por una petición: un testigo que se muere con un mensaje raro deja de
      // ser testigo justo cuando alguien tiene interés en que lo deje de ser.
      handle(payload, payload.publickey || from)
        .catch((e) => /** @type {SealersReply} */ ({ ok: false, error: e.message }))
        .then((r) => { try { client.send(from, { op: r.op || OP + '.result', ...r }) } catch (_) {} })
    })

    // El id corto, no la pubkey: una pubkey es un JWK entero y en el log salía el
    // `{"key_ops":[` en vez de algo que alguien pueda comparar de un vistazo.
    const id = device?.publickey ? (await pubkeyId(device.publickey)).slice(0, 8).toUpperCase() : '????????'
    // ANUNCIARSE. Se republica en cada reconexión porque el canal va por token de sesión:
    // al reconectar el token es otro y el anuncio viejo ya no lleva a ninguna parte.
    const announce = async () => {
      // El `extraData` no lo devuelve `list` (solo tokens), así que va por documentación:
      // quién es de verdad se pregunta con `sealers.whois`.
      try { await client.publish(CHANNEL, { role: 'sealers', repo }) } catch (e) { log('[sealers] could not announce:', /** @type {Error} */ (e).message) }
    }
    await announce()
    client.on('token', () => { announce().catch(() => {}) })

    log(`[sealers] listening on the proxy as ${id} · repo ${repo} · announced in ${CHANNEL}`)
    return { handle, client, id, pubkey: device?.publickey, close: async () => { try { client.disconnect?.() } catch (_) {} } }
  })()
}

export default { startSealersService, OP, WHOIS, CHANNEL, QUOTA }
