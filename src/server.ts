import type { Hooks, Plugin, PluginInput, PluginOptions } from "@opencode-ai/plugin"
import os from "node:os"
import { createServer, type Server } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
const ISSUER = "https://auth.openai.com"
const CODEX_API_ENDPOINT = "https://chatgpt.com/backend-api/codex/responses"
const OAUTH_PORT = 1455
const OAUTH_DUMMY_KEY = "opencode-codex-switcher-oauth"
const OAUTH_POLLING_SAFETY_MARGIN_MS = 3000
const PROVIDER_NPM = "@ai-sdk/openai"
const PLUGIN_USER_AGENT = "opencode-codex-switcher/0.1.0"
const ALLOWED_MODELS = new Set(["gpt-5.5", "gpt-5.2", "gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-mini"])

type AccountKey = "personal" | "work"

type AccountOptions = {
  id?: string
  name?: string
  enabled?: boolean
}

type CodexProfilesOptions = PluginOptions & {
  personal?: AccountOptions
  work?: AccountOptions
}

type PkceCodes = {
  verifier: string
  challenge: string
}

type TokenResponse = {
  id_token?: string
  access_token: string
  refresh_token: string
  expires_in?: number
}

type IdTokenClaims = {
  chatgpt_account_id?: string
  organizations?: Array<{ id: string }>
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string
  }
}

type OAuthAuth = {
  type: "oauth"
  refresh: string
  access?: string
  expires: number
  accountId?: string
}

type ModelsDevModel = {
  id: string
  name: string
  limit: {
    context: number
    input?: number
    output: number
  }
  experimental?: {
    modes?: Record<
      string,
      {
        provider?: {
          body?: Record<string, unknown>
          headers?: Record<string, string>
        }
      }
    >
  }
  [key: string]: unknown
}

type ModelsDevResponse = {
  openai?: {
    models?: Record<string, ModelsDevModel>
  }
}

type ProviderConfig = Record<string, unknown> & {
  name?: string
  npm?: string
  env?: string[]
  models?: Record<string, unknown>
}

type ConfigWithProviders = {
  provider?: Record<string, ProviderConfig>
}

type PendingOAuth = {
  pkce: PkceCodes
  state: string
  resolve: (tokens: TokenResponse) => void
  reject: (error: Error) => void
}

function accountOptions(key: AccountKey, options?: PluginOptions) {
  const opts = (options ?? {}) as CodexProfilesOptions
  const value = opts[key] ?? {}
  const defaults = {
    personal: { id: "openai-personal", name: "OpenAI personal" },
    work: { id: "openai-work", name: "OpenAI work" },
  } satisfies Record<AccountKey, { id: string; name: string }>

  return {
    id: value.id ?? defaults[key].id,
    name: value.name ?? defaults[key].name,
    enabled: value.enabled ?? true,
  }
}

function modelsDevURL() {
  const base = process.env.OPENCODE_MODELS_URL ?? "https://models.dev"
  return `${base.replace(/\/$/, "")}/api.json`
}

async function generatePKCE(): Promise<PkceCodes> {
  const verifier = generateRandomString(43)
  const data = new TextEncoder().encode(verifier)
  const hash = await crypto.subtle.digest("SHA-256", data)
  return { verifier, challenge: base64UrlEncode(hash) }
}

function generateRandomString(length: number) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return Array.from(bytes)
    .map((b) => chars[b % chars.length])
    .join("")
}

function base64UrlEncode(buffer: ArrayBuffer) {
  return Buffer.from(buffer).toString("base64url")
}

function generateState() {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer)
}

function parseJwtClaims(token: string): IdTokenClaims | undefined {
  const parts = token.split(".")
  if (parts.length !== 3) return undefined
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString()) as IdTokenClaims
  } catch {
    return undefined
  }
}

function extractAccountIdFromClaims(claims: IdTokenClaims) {
  return (
    claims.chatgpt_account_id ||
    claims["https://api.openai.com/auth"]?.chatgpt_account_id ||
    claims.organizations?.[0]?.id
  )
}

function extractAccountId(tokens: TokenResponse) {
  if (tokens.id_token) {
    const claims = parseJwtClaims(tokens.id_token)
    const accountID = claims && extractAccountIdFromClaims(claims)
    if (accountID) return accountID
  }
  if (tokens.access_token) {
    const claims = parseJwtClaims(tokens.access_token)
    return claims ? extractAccountIdFromClaims(claims) : undefined
  }
  return undefined
}

function buildAuthorizeUrl(redirectUri: string, pkce: PkceCodes, state: string) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: "openid profile email offline_access",
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    state,
    originator: "opencode",
  })
  return `${ISSUER}/oauth/authorize?${params.toString()}`
}

async function exchangeCodeForTokens(code: string, redirectUri: string, pkce: PkceCodes): Promise<TokenResponse> {
  const response = await fetch(`${ISSUER}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: CLIENT_ID,
      code_verifier: pkce.verifier,
    }).toString(),
  })
  if (!response.ok) throw new Error(`Token exchange failed: ${response.status}`)
  return (await response.json()) as TokenResponse
}

async function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  const response = await fetch(`${ISSUER}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }).toString(),
  })
  if (!response.ok) throw new Error(`Token refresh failed: ${response.status}`)
  return (await response.json()) as TokenResponse
}

function escapeHtml(value: unknown) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

const HTML_SUCCESS = `<!doctype html>
<html><head><title>OpenCode Authorization Successful</title></head>
<body><h1>Authorization Successful</h1><p>You can close this window and return to OpenCode.</p><script>setTimeout(() => window.close(), 2000)</script></body></html>`

const HTML_ERROR = (error: unknown) => `<!doctype html>
<html><head><title>OpenCode Authorization Failed</title></head>
<body><h1>Authorization Failed</h1><p>${escapeHtml(error)}</p></body></html>`

let oauthServer: Server | undefined
let pendingOAuth: PendingOAuth | undefined

async function startOAuthServer() {
  if (oauthServer) return { port: OAUTH_PORT, redirectUri: `http://localhost:${OAUTH_PORT}/auth/callback` }

  oauthServer = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${OAUTH_PORT}`)

    if (url.pathname === "/auth/callback") {
      const code = url.searchParams.get("code")
      const state = url.searchParams.get("state")
      const error = url.searchParams.get("error")
      const errorDescription = url.searchParams.get("error_description")

      if (error) {
        const errorMsg = errorDescription || error
        pendingOAuth?.reject(new Error(errorMsg))
        pendingOAuth = undefined
        res.writeHead(200, { "Content-Type": "text/html" })
        res.end(HTML_ERROR(errorMsg))
        return
      }

      if (!code) {
        const errorMsg = "Missing authorization code"
        pendingOAuth?.reject(new Error(errorMsg))
        pendingOAuth = undefined
        res.writeHead(400, { "Content-Type": "text/html" })
        res.end(HTML_ERROR(errorMsg))
        return
      }

      if (!pendingOAuth || state !== pendingOAuth.state) {
        const errorMsg = "Invalid OAuth state"
        pendingOAuth?.reject(new Error(errorMsg))
        pendingOAuth = undefined
        res.writeHead(400, { "Content-Type": "text/html" })
        res.end(HTML_ERROR(errorMsg))
        return
      }

      const current = pendingOAuth
      pendingOAuth = undefined
      exchangeCodeForTokens(code, `http://localhost:${OAUTH_PORT}/auth/callback`, current.pkce)
        .then((tokens) => current.resolve(tokens))
        .catch((err: unknown) => current.reject(err instanceof Error ? err : new Error(String(err))))

      res.writeHead(200, { "Content-Type": "text/html" })
      res.end(HTML_SUCCESS)
      return
    }

    res.writeHead(404)
    res.end("Not found")
  })

  try {
    await new Promise<void>((resolve, reject) => {
      oauthServer?.listen(OAUTH_PORT, resolve)
      oauthServer?.on("error", reject)
    })
  } catch (error) {
    oauthServer = undefined
    throw error
  }

  return { port: OAUTH_PORT, redirectUri: `http://localhost:${OAUTH_PORT}/auth/callback` }
}

function stopOAuthServer() {
  oauthServer?.close()
  oauthServer = undefined
}

function waitForOAuthCallback(pkce: PkceCodes, state: string) {
  return new Promise<TokenResponse>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingOAuth) {
        pendingOAuth = undefined
        reject(new Error("OAuth callback timeout"))
      }
    }, 5 * 60 * 1000)

    pendingOAuth = {
      pkce,
      state,
      resolve: (tokens) => {
        clearTimeout(timeout)
        resolve(tokens)
      },
      reject: (error) => {
        clearTimeout(timeout)
        reject(error)
      },
    }
  })
}

function mergeHeaders(headers: HeadersInit | undefined) {
  const result = new Headers()
  if (!headers) return result
  if (headers instanceof Headers) {
    headers.forEach((value, key) => result.set(key, value))
    return result
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (value !== undefined) result.set(key, String(value))
    }
    return result
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result.set(key, String(value))
  }
  return result
}

function rewriteCodexUrl(requestInput: RequestInfo | URL) {
  const parsed = requestInput instanceof URL ? requestInput : new URL(typeof requestInput === "string" ? requestInput : requestInput.url)
  if (parsed.pathname.includes("/v1/responses") || parsed.pathname.includes("/chat/completions")) {
    return new URL(CODEX_API_ENDPOINT)
  }
  return parsed
}

function isAllowedCodexModel(model: ModelsDevModel) {
  if (ALLOWED_MODELS.has(model.id)) return true
  const match = model.id.match(/^gpt-(\d+\.\d+)/)
  return match ? parseFloat(match[1]) > 5.4 : false
}

// Mirrors OpenCode's bundled OpenAI Codex model filtering while keeping the
// source metadata live from models.dev for custom provider IDs.
function freeModel(model: ModelsDevModel): ModelsDevModel {
  const { experimental, ...rest } = model
  return {
    ...rest,
    cost: {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
    },
    limit: model.id.includes("gpt-5.5")
      ? {
          context: 400000,
          input: 272000,
          output: 128000,
        }
      : model.limit,
  }
}

function camelCaseProviderBody(body: Record<string, unknown> | undefined) {
  return Object.fromEntries(
    Object.entries(body ?? {}).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]),
  )
}

let openAIModelsPromise: Promise<Record<string, unknown>> | undefined

function openAIModels() {
  openAIModelsPromise ??= fetchOpenAIModels()
  return openAIModelsPromise
}

async function fetchOpenAIModels() {
  const response = await fetch(modelsDevURL())
  if (!response.ok) throw new Error(`models.dev failed: ${response.status}`)
  const api = (await response.json()) as ModelsDevResponse
  const openai = api.openai?.models
  if (!openai) throw new Error("models.dev response did not include OpenAI")

  const result: Record<string, unknown> = {}
  for (const model of Object.values(openai)) {
    if (!isAllowedCodexModel(model)) continue

    result[model.id] = freeModel(model)

    for (const [mode, opts] of Object.entries(model.experimental?.modes ?? {})) {
      result[`${model.id}-${mode}`] = {
        ...freeModel(model),
        id: model.id,
        name: `${model.name} ${mode[0].toUpperCase()}${mode.slice(1)}`,
        ...(opts.provider?.body ? { options: camelCaseProviderBody(opts.provider.body) } : {}),
        ...(opts.provider?.headers ? { headers: opts.provider.headers } : {}),
      }
    }
  }
  return result
}

async function configureProvider(config: ConfigWithProviders, providerID: string, name: string) {
  config.provider ??= {}
  const existing = config.provider[providerID] ?? {}
  config.provider[providerID] = {
    ...existing,
    name,
    npm: PROVIDER_NPM,
    env: [],
    models: {
      ...(await openAIModels()),
      ...(existing.models ?? {}),
    },
  }
}

function createAccountPlugin(key: AccountKey): Plugin {
  return async (input: PluginInput, options?: PluginOptions): Promise<Hooks> => {
    const account = accountOptions(key, options)
    if (!account.enabled) return {}

    const sessionInstructions = new Map<string, string>()

    return {
      async config(config) {
        await configureProvider(config as ConfigWithProviders, account.id, account.name)
      },
      auth: {
        provider: account.id,
        methods: [
          {
            label: "OpenAI Codex (browser)",
            type: "oauth",
            authorize: async () => {
              const { redirectUri } = await startOAuthServer()
              const pkce = await generatePKCE()
              const state = generateState()
              const authUrl = buildAuthorizeUrl(redirectUri, pkce, state)
              const callbackPromise = waitForOAuthCallback(pkce, state)

              return {
                url: authUrl,
                instructions: `Complete authorization for ${account.name} in your browser.`,
                method: "auto",
                callback: async () => {
                  try {
                    const tokens = await callbackPromise
                    return {
                      type: "success",
                      refresh: tokens.refresh_token,
                      access: tokens.access_token,
                      expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                      accountId: extractAccountId(tokens),
                    }
                  } finally {
                    stopOAuthServer()
                  }
                },
              }
            },
          },
          {
            label: "OpenAI Codex (headless)",
            type: "oauth",
            authorize: async () => {
              const deviceResponse = await fetch(`${ISSUER}/api/accounts/deviceauth/usercode`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "User-Agent": PLUGIN_USER_AGENT,
                },
                body: JSON.stringify({ client_id: CLIENT_ID }),
              })
              if (!deviceResponse.ok) throw new Error("Failed to initiate device authorization")

              const deviceData = (await deviceResponse.json()) as {
                device_auth_id: string
                user_code: string
                interval: string
              }
              const interval = Math.max(parseInt(deviceData.interval) || 5, 1) * 1000

              return {
                url: `${ISSUER}/codex/device`,
                instructions: `Enter code for ${account.name}: ${deviceData.user_code}`,
                method: "auto",
                async callback() {
                  while (true) {
                    const response = await fetch(`${ISSUER}/api/accounts/deviceauth/token`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "User-Agent": PLUGIN_USER_AGENT,
                      },
                      body: JSON.stringify({
                        device_auth_id: deviceData.device_auth_id,
                        user_code: deviceData.user_code,
                      }),
                    })

                    if (response.ok) {
                      const data = (await response.json()) as {
                        authorization_code: string
                        code_verifier: string
                      }
                      const tokenResponse = await fetch(`${ISSUER}/oauth/token`, {
                        method: "POST",
                        headers: { "Content-Type": "application/x-www-form-urlencoded" },
                        body: new URLSearchParams({
                          grant_type: "authorization_code",
                          code: data.authorization_code,
                          redirect_uri: `${ISSUER}/deviceauth/callback`,
                          client_id: CLIENT_ID,
                          code_verifier: data.code_verifier,
                        }).toString(),
                      })
                      if (!tokenResponse.ok) throw new Error(`Token exchange failed: ${tokenResponse.status}`)

                      const tokens = (await tokenResponse.json()) as TokenResponse
                      return {
                        type: "success",
                        refresh: tokens.refresh_token,
                        access: tokens.access_token,
                        expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                        accountId: extractAccountId(tokens),
                      }
                    }

                    if (response.status !== 403 && response.status !== 404) return { type: "failed" }
                    await sleep(interval + OAUTH_POLLING_SAFETY_MARGIN_MS)
                  }
                },
              }
            },
          },
        ],
        async loader(getAuth) {
          const auth = (await getAuth()) as OAuthAuth | undefined
          if (!auth || auth.type !== "oauth") return {}

          return {
            apiKey: OAUTH_DUMMY_KEY,
            async fetch(requestInput: RequestInfo | URL, init: RequestInit = {}) {
              const currentAuth = (await getAuth()) as OAuthAuth | undefined
              if (!currentAuth || currentAuth.type !== "oauth") return fetch(requestInput, init)

              let access = currentAuth.access
              let accountID = currentAuth.accountId
              if (!access || currentAuth.expires < Date.now()) {
                const tokens = await refreshAccessToken(currentAuth.refresh)
                access = tokens.access_token
                accountID = extractAccountId(tokens) || accountID
                await input.client.auth.set({
                  path: { id: account.id },
                  body: {
                    type: "oauth",
                    refresh: tokens.refresh_token,
                    access,
                    expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
                    ...(accountID ? { accountId: accountID } : {}),
                  },
                })
              }

              const headers = mergeHeaders(init.headers)
              headers.delete("authorization")
              headers.set("authorization", `Bearer ${access}`)
              if (accountID) headers.set("ChatGPT-Account-Id", accountID)

              return fetch(rewriteCodexUrl(requestInput), { ...init, headers })
            },
          }
        },
      },
      "chat.headers": async (chat, output) => {
        if (chat.model.providerID !== account.id) return
        output.headers.originator = "opencode"
        output.headers["User-Agent"] = `${PLUGIN_USER_AGENT} (${os.platform()} ${os.release()}; ${os.arch()})`
        output.headers.session_id = chat.sessionID
      },
      "chat.params": async (chat, output) => {
        if (chat.model.providerID !== account.id) return
        output.options.instructions = sessionInstructions.get(chat.sessionID) ?? "You are OpenCode."
        output.maxOutputTokens = undefined
      },
      "experimental.chat.system.transform": async (chat, output) => {
        if (chat.model.providerID !== account.id) return
        if (!chat.sessionID) return
        sessionInstructions.set(chat.sessionID, output.system.filter(Boolean).join("\n"))
      },
    }
  }
}

export const OpenAIPersonal = createAccountPlugin("personal")
export const OpenAIWork = createAccountPlugin("work")
