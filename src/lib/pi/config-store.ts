import "@/lib/pi/env";
import fs from "fs/promises";
import path from "path";
import * as PiSdk from "@earendil-works/pi-coding-agent";
import type { ModelRegistry, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { PiRuntimeStats } from "@/lib/pi/types";
import { followWorkspaceModelWhere, getWorkDir, loadProjectModelSettings } from "@/lib/storage/project-store";
import { canProbeProviderApi, isLocalOnlyBaseUrl, probeModelProvider, type ProviderProbe } from "@/lib/pi/provider-probe";

type StoredCredentialInfo = { providerId: string; type: string };
type StoredCredentialRecord = { type: string; key?: string; env?: Record<string, string> };

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

import {
  managedCatalogAgeMs,
  managedDefaultTextModel,
  managedGatewayBaseUrl,
  readManagedCatalog,
  readManagedTextCatalog,
  refreshManagedCatalog,
  usableManagedTextModels,
  MANAGED_MODEL_CONTEXT_WINDOW as CATALOG_CONTEXT_WINDOW,
  MANAGED_MODEL_MAX_TOKENS as CATALOG_MAX_TOKENS,
  type ManagedCatalogModel,
} from "@/lib/pi/managed-models";
import { pickManagedRuntimeModel } from "@/lib/pi/project-model-choice";

export function eggentAiModelLabel(): string {
  return process.env.EGGENT_AI_MODEL_LABEL?.trim() || "Eggent AI";
}

function getPiSdkExport<T = unknown>(name: string): T {
  const sdk = PiSdk as unknown as Record<string, unknown> & { default?: Record<string, unknown> };
  const value = sdk[name] ?? sdk.default?.[name];
  if (!value) {
    throw new Error(`Eggent runtime SDK export "${name}" is unavailable. Rebuild the Docker image with the current dependencies.`);
  }
  return value as T;
}

export function getPiAgentDir(): string {
  const getAgentDir = (PiSdk as unknown as { getAgentDir?: () => string; default?: { getAgentDir?: () => string } }).getAgentDir
    ?? (PiSdk as unknown as { default?: { getAgentDir?: () => string } }).default?.getAgentDir;
  if (typeof getAgentDir === "function") {
    return getAgentDir();
  }
  return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(process.cwd(), "data", "pi-agent");
}

export function getPiAuthPath(): string {
  return path.join(getPiAgentDir(), "auth.json");
}

export function getPiModelsPath(): string {
  return path.join(getPiAgentDir(), "models.json");
}

function getEggentAiLockOverridePath(): string {
  return path.join(getPiAgentDir(), "eggent-ai-lock.json");
}

let webSearchWorkflowEnsured = false;

/**
 * Keep pi-web-access out of its interactive "search curator" mode.
 *
 * The curator streams results into a browser window it opens itself. Eggent
 * serves a web UI and registers a UI context for MCP prompts, so the extension
 * believes a terminal user is present, tries to open a browser that does not
 * exist, and the failure path throws instead of falling back — surfacing
 * `sendCuratorFallbackUpdate is not defined` to the user in place of results.
 *
 * Pinning the workflow to "none" resolves it before that branch is reached. Only
 * the workflow key is written, so provider API keys in the same file survive.
 */
export async function ensureWebSearchWorkflow(): Promise<void> {
  if (webSearchWorkflowEnsured) return;
  webSearchWorkflowEnsured = true;

  const configPath = path.join(getPiAgentDir(), "web-search.json");
  try {
    let config: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(configPath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      // Missing or unreadable config: start from an empty one.
    }

    if (config.workflow === "none") return;
    config.workflow = "none";
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  } catch (error) {
    // Web search still works without this; never block a run over it.
    console.warn("[eggent] Could not pin the web search workflow:", error instanceof Error ? error.message : error);
    webSearchWorkflowEnsured = false;
  }
}

async function readEggentAiLockOverride(): Promise<{ disabled?: boolean }> {
  try {
    const content = await fs.readFile(getEggentAiLockOverridePath(), "utf-8");
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as { disabled?: boolean }
      : {};
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw error;
  }
}

/** Back to the default state: no override file rather than an empty one. */
async function removeEggentAiLockOverride(): Promise<void> {
  await fs.rm(getEggentAiLockOverridePath(), { force: true });
}

async function writeEggentAiLockOverride(content: { disabled?: boolean }): Promise<void> {
  const filePath = getEggentAiLockOverridePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

async function readAuthJson(): Promise<Record<string, StoredCredentialRecord>> {
  try {
    const content = await fs.readFile(getPiAuthPath(), "utf-8");
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, StoredCredentialRecord>
      : {};
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw error;
  }
}

function readJsonRecord(content: string): Record<string, unknown> {
  const parsed = JSON.parse(content) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
}

export interface ImageGenerationState {
  enabled: boolean;
  provider: "eggent" | "custom" | "none";
  label: string;
  providerId?: string;
  model?: string;
  reason?: string;
}

function getImageBackendPath(): string {
  return path.join(getPiAgentDir(), "image-generation.json");
}

export async function readImageBackendConfig(): Promise<{ provider: string; model: string } | null> {
  try {
    const content = await fs.readFile(getImageBackendPath(), "utf-8");
    const parsed = readJsonRecord(content);
    const provider = typeof parsed.provider === "string" ? parsed.provider.trim() : "";
    const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
    return provider && model ? { provider, model } : null;
  } catch {
    return null;
  }
}

async function writeImageBackendConfig(content: { provider: string; model: string } | null): Promise<void> {
  const filePath = getImageBackendPath();
  if (!content) {
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

/** Base URL for a provider, taking a models.json override over the built-in one. */
async function providerBaseUrl(providerId: string): Promise<string> {
  const models = readJsonRecord(await readPiModelsJson().catch(() => "{}"));
  const providersValue = models.providers;
  const providers = providersValue && typeof providersValue === "object" && !Array.isArray(providersValue)
    ? providersValue as Record<string, unknown>
    : {};
  const override = providers[providerId];
  if (override && typeof override === "object" && !Array.isArray(override)) {
    const url = (override as Record<string, unknown>).baseUrl;
    if (typeof url === "string" && url.trim()) return url.trim().replace(/\/+$/, "");
  }
  try {
    const runtime = await getPiModelRuntime();
    const provider = runtime.getProviders().find((item) => item.id === providerId) as { baseUrl?: string } | undefined;
    if (typeof provider?.baseUrl === "string" && provider.baseUrl.trim()) {
      return provider.baseUrl.trim().replace(/\/+$/, "");
    }
  } catch {
    // Falls through to "no base url", which is reported as not configured.
  }
  return "";
}

/** Which API dialect a provider speaks, models.json override first. */
async function providerApi(providerId: string): Promise<string | undefined> {
  const models = readJsonRecord(await readPiModelsJson().catch(() => "{}"));
  const providersValue = models.providers;
  const providers = providersValue && typeof providersValue === "object" && !Array.isArray(providersValue)
    ? providersValue as Record<string, unknown>
    : {};
  const override = providers[providerId];
  if (override && typeof override === "object" && !Array.isArray(override)) {
    const api = (override as Record<string, unknown>).api;
    if (typeof api === "string" && api.trim()) return api.trim().toLowerCase();
  }
  try {
    const runtime = await getPiModelRuntime();
    const provider = runtime.getProviders().find((item) => item.id === providerId) as { api?: unknown } | undefined;
    if (typeof provider?.api === "string" && provider.api.trim()) return provider.api.trim().toLowerCase();
  } catch {
    // Unknown dialect means "do not probe", which is the safe answer.
  }
  return undefined;
}

/**
 * Which image backend this workspace can actually use right now.
 *
 * Images used to be enabled by the mere presence of the managed gateway token,
 * which survives switching to your own model - so a workspace that had
 * deliberately left Eggent AI still showed Eggent image generation as active
 * and still spent included credits on it. The two now travel together: the
 * managed backend serves images while the managed text model is the one
 * answering, and after that only when the person turned it back on for images
 * (see {@link readServiceOptIns}). Otherwise a workspace on its own provider
 * brings its own image model, or has none, and both the settings screen and the
 * agent say so plainly.
 */
export async function getImageGenerationState(): Promise<ImageGenerationState> {
  const [auth, modelLock, optIns] = await Promise.all([
    readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({})),
    getEggentAiModelLockState(),
    readServiceOptIns(),
  ]);

  if (modelLock.locked || optIns.images) {
    if (await managedImagesUsable(auth)) {
      return { enabled: true, provider: "eggent", label: modelLock.label, providerId: "eggent-ai" };
    }
    return { enabled: false, provider: "none", label: "Not configured", reason: "missing_managed_gateway_token" };
  }

  const configured = await readImageBackendConfig();
  if (!configured) {
    return { enabled: false, provider: "none", label: "Not configured", reason: "no_image_model_selected" };
  }
  const credential = auth[configured.provider];
  if (!credential) {
    return {
      enabled: false,
      provider: "none",
      label: "Not configured",
      providerId: configured.provider,
      model: configured.model,
      reason: "image_provider_not_connected",
    };
  }
  const baseUrl = await providerBaseUrl(configured.provider);
  if (!baseUrl) {
    return {
      enabled: false,
      provider: "none",
      label: "Not configured",
      providerId: configured.provider,
      model: configured.model,
      reason: "image_provider_has_no_base_url",
    };
  }
  return {
    enabled: true,
    provider: "custom",
    label: `${configured.provider} · ${configured.model}`,
    providerId: configured.provider,
    model: configured.model,
  };
}

/**
 * The same decision as {@link getImageGenerationState}, plus the endpoint.
 *
 * Kept here rather than re-derived by the tool so there is one place that
 * decides whether images are available and where they are sent.
 */
export async function resolveImageBackend(): Promise<
  { providerId: string; model: string; baseUrl: string; managed: boolean } | null
> {
  const state = await getImageGenerationState();
  if (!state.enabled || !state.providerId) return null;
  const baseUrl = await providerBaseUrl(state.providerId);
  if (!baseUrl) return null;
  return {
    providerId: state.providerId,
    model: state.provider === "eggent" ? "eggent-ai" : state.model || "",
    baseUrl,
    managed: state.provider === "eggent",
  };
}

/**
 * Point image generation at one of the workspace's own providers.
 *
 * Only providers this workspace already holds a credential for are accepted, so
 * saving cannot leave the same "selected but unusable" state that the text model
 * used to allow. Passing null clears the choice.
 */
export async function setImageGenerationBackend(
  input: { provider: string; model: string } | null
): Promise<ImageGenerationState> {
  if (!input) {
    await writeImageBackendConfig(null);
    await setServiceOptIn("images", false);
    return await getImageGenerationState();
  }
  const provider = input.provider.trim();
  const model = input.model.trim();
  if (!provider || !model) throw new Error("Choose an image provider and enter a model id.");
  const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));
  if (!auth[provider]) {
    throw new Error(`Connect ${provider} first: this workspace has no credential for it.`);
  }
  if (auth[provider].type !== "api_key" || !auth[provider].key?.trim()) {
    throw new Error(`${provider} is signed in without an API key, and image requests need one.`);
  }
  if (!(await providerBaseUrl(provider))) {
    throw new Error(`${provider} has no base URL, so it cannot serve image requests.`);
  }
  await writeImageBackendConfig({ provider, model });
  // One choice per service: a provider of one's own replaces Eggent AI for it.
  await setServiceOptIn("images", false);
  return await getImageGenerationState();
}

// --- What else the included model does --------------------------------------
//
// The included model is more than the chat: it draws images, transcribes voice
// and runs the look-back that keeps learned notes. The three used to follow a
// workspace's departure each in its own way - images stopped, voice fell back to
// whisper, and the look-back went on running on the included model and spending
// its balance - so leaving was never quite leaving. One rule now: while the
// workspace answers on the included model, all three use it; once it leaves,
// none of them does until the person turns one back on in Settings. Leaving
// again turns them all off again (disableEggentAiModelLock), so "I left" always
// means nothing more is spent there.

export type EggentAiService = "images" | "speech" | "learning";
const EGGENT_AI_SERVICES: readonly EggentAiService[] = ["images", "speech", "learning"];

function getServiceOptInsPath(): string {
  return path.join(getPiAgentDir(), "eggent-ai-services.json");
}

/** The services Eggent AI was turned back on for while the workspace is on its own model. */
export async function readServiceOptIns(): Promise<Record<EggentAiService, boolean>> {
  const optIns: Record<EggentAiService, boolean> = { images: false, speech: false, learning: false };
  try {
    const parsed = readJsonRecord(await fs.readFile(getServiceOptInsPath(), "utf-8"));
    for (const service of EGGENT_AI_SERVICES) optIns[service] = parsed[service] === true;
  } catch {
    // No file, or not one we can read: nothing was turned on.
  }
  return optIns;
}

async function setServiceOptIn(service: EggentAiService, on: boolean): Promise<void> {
  const optIns = await readServiceOptIns();
  if (optIns[service] === on) return;
  optIns[service] = on;
  const filePath = getServiceOptInsPath();
  if (!EGGENT_AI_SERVICES.some((name) => optIns[name])) {
    await fs.rm(filePath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(optIns, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, filePath);
}

/** Every service back to its own-model default: what leaving the included model means. */
export async function clearServiceOptIns(): Promise<void> {
  await fs.rm(getServiceOptInsPath(), { force: true }).catch(() => undefined);
}

/** Whether the included backend can serve images: its credential and its address. */
async function managedImagesUsable(auth: Record<string, StoredCredentialRecord>): Promise<boolean> {
  const token = typeof auth["eggent-ai"]?.key === "string" ? auth["eggent-ai"].key : "";
  return token.startsWith("eggw_") && Boolean(await providerBaseUrl("eggent-ai"));
}

function speechCloudDisabled(): boolean {
  const value = process.env.EGGENT_STT_CLOUD?.trim().toLowerCase();
  return value === "0" || value === "false" || value === "off" || value === "no";
}

/** Where the included model's gateway takes a recording, or null when it cannot. */
async function managedSpeechTarget(): Promise<{ url: string; token: string } | null> {
  if (speechCloudDisabled()) return null;
  const base = managedGatewayBaseUrl();
  if (!base) return null;
  const token = await getManagedGatewayToken();
  if (!token) return null;
  return { url: `${base.replace(/\/+$/, "")}/audio/transcriptions`, token };
}

function getSpeechBackendPath(): string {
  return path.join(getPiAgentDir(), "speech-transcription.json");
}

/** The workspace's own provider and model for voice, when one was chosen. */
export async function readSpeechBackendConfig(): Promise<{ provider: string; model: string } | null> {
  try {
    const parsed = readJsonRecord(await fs.readFile(getSpeechBackendPath(), "utf-8"));
    const provider = typeof parsed.provider === "string" ? parsed.provider.trim() : "";
    const model = typeof parsed.model === "string" ? parsed.model.trim() : "";
    return provider && model ? { provider, model } : null;
  } catch {
    return null;
  }
}

async function writeSpeechBackendConfig(content: { provider: string; model: string } | null): Promise<void> {
  const filePath = getSpeechBackendPath();
  if (!content) {
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

/**
 * Whether a provider can transcribe: a key of its own and the OpenAI dialect.
 *
 * A transcription is a plain `POST /audio/transcriptions` with that key, in the
 * OpenAI-compatible shape - a subscription signed in with OAuth has no key to
 * send, and providers of other dialects expect something else - so only those
 * providers are offered, and only they can be saved.
 */
async function speechProviderProblem(
  provider: string,
  auth: Record<string, StoredCredentialRecord>
): Promise<SpeechTranscriptionState["reason"] | undefined> {
  const credential = auth[provider];
  if (!credential) return "provider_not_connected";
  if (credential.type !== "api_key" || typeof credential.key !== "string" || !credential.key.trim()) {
    return "provider_has_no_key";
  }
  if (!(await providerBaseUrl(provider))) return "provider_has_no_base_url";
  const api = await providerApi(provider);
  if (api && !api.startsWith("openai")) return "provider_cannot_transcribe";
  return undefined;
}

export interface SpeechTranscriptionState {
  /** Who turns voice into text: the included model, the workspace's own provider, or whisper here. */
  use: "eggent" | "provider" | "local";
  /** True when this follows the included model rather than a choice made in Settings. */
  automatic: boolean;
  providerId?: string;
  model?: string;
  /** Why the choice cannot be used right now; whisper on this server answers meanwhile. */
  reason?:
    | "managed_unavailable"
    | "provider_not_connected"
    | "provider_has_no_key"
    | "provider_has_no_base_url"
    | "provider_cannot_transcribe";
}

/** Who transcribes voice in this workspace, by the same rule as images. */
export async function getSpeechTranscriptionState(): Promise<SpeechTranscriptionState> {
  const [modelLock, optIns] = await Promise.all([getEggentAiModelLockState(), readServiceOptIns()]);
  if (modelLock.locked || optIns.speech) {
    const target = await managedSpeechTarget();
    return { use: "eggent", automatic: modelLock.locked, ...(target ? {} : { reason: "managed_unavailable" as const }) };
  }
  const configured = await readSpeechBackendConfig();
  if (!configured) return { use: "local", automatic: true };
  const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));
  const reason = await speechProviderProblem(configured.provider, auth);
  return { use: "provider", automatic: false, providerId: configured.provider, model: configured.model, ...(reason ? { reason } : {}) };
}

export type SpeechBackend =
  | { kind: "eggent"; url: string; token: string }
  | { kind: "provider"; url: string; token: string; model: string; providerId: string };

/** Where a recording goes, or null for whisper on this server. */
export async function resolveSpeechBackend(): Promise<SpeechBackend | null> {
  const state = await getSpeechTranscriptionState();
  if (state.use === "eggent") {
    const target = await managedSpeechTarget();
    return target ? { kind: "eggent", ...target } : null;
  }
  if (state.use !== "provider" || state.reason || !state.providerId || !state.model) return null;
  const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));
  const token = auth[state.providerId]?.key?.trim() || "";
  const baseUrl = await providerBaseUrl(state.providerId);
  if (!token || !baseUrl) return null;
  return { kind: "provider", url: `${baseUrl}/audio/transcriptions`, token, model: state.model, providerId: state.providerId };
}

/**
 * Whether the learning look-back may run on the included model, and whether it
 * should prefer it.
 *
 * It follows the chat it looks back on: a chat answered by the included model -
 * the whole workspace on it, or one project put on it on purpose - is looked
 * back on there, on the deployment's model for it if one is named. Once the
 * person turned the included model on for the look-back, any chat is. Otherwise
 * it runs on the chat's own model, whatever the deployment names for it: that
 * name used to win regardless, so a workspace that had left kept paying for
 * every look-back.
 */
export async function learningModelPolicy(chatProvider?: string): Promise<{ managedAllowed: boolean; managedFirst: boolean }> {
  if (chatProvider && (await isManagedProviderId(chatProvider))) return { managedAllowed: true, managedFirst: false };
  if ((await getEggentAiModelLockState()).locked) return { managedAllowed: true, managedFirst: false };
  const optedIn = (await readServiceOptIns()).learning && Boolean(await getManagedProviderId());
  return { managedAllowed: optedIn, managedFirst: optedIn };
}

export type ServiceChoice =
  | { service: "images"; use: "off" | "eggent" }
  | { service: "images"; use: "provider"; provider: string; model: string }
  | { service: "speech"; use: "local" | "eggent" }
  | { service: "speech"; use: "provider"; provider: string; model: string }
  | { service: "learning"; use: "chat" | "eggent" };

/**
 * Make one choice for one service.
 *
 * Only meaningful on the workspace's own model: on the included one all three
 * already use it, and a choice made there would only come back to surprise
 * somebody after they leave. Each service holds one choice - turning Eggent AI
 * on for voice forgets a voice provider and the other way round - so the
 * screen and the run never disagree about which of two saved things applies.
 */
export async function setServiceChoice(choice: ServiceChoice): Promise<void> {
  const modelLock = await getEggentAiModelLockState();
  if (modelLock.locked) {
    throw new Error(`This workspace runs on ${modelLock.label}, which already draws, transcribes and learns for it.`);
  }
  const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));

  if (choice.use === "eggent") {
    const usable = choice.service === "images"
      ? await managedImagesUsable(auth)
      : choice.service === "speech"
        ? Boolean(await managedSpeechTarget())
        : Boolean(await getManagedProviderId());
    if (!usable) throw new Error(`${modelLock.label} is not available in this workspace.`);
    if (choice.service === "images") await writeImageBackendConfig(null);
    if (choice.service === "speech") await writeSpeechBackendConfig(null);
    await setServiceOptIn(choice.service, true);
    return;
  }

  if (choice.use === "provider") {
    const provider = choice.provider.trim();
    const model = choice.model.trim();
    if (choice.service === "images") {
      await setImageGenerationBackend({ provider, model });
      return;
    }
    if (!provider || !model) throw new Error("Choose a provider and enter a model id.");
    const problem = await speechProviderProblem(provider, auth);
    if (problem === "provider_not_connected") throw new Error(`Connect ${provider} first: this workspace has no credential for it.`);
    if (problem === "provider_has_no_key") throw new Error(`${provider} is signed in without an API key, and transcription needs one.`);
    if (problem === "provider_has_no_base_url") throw new Error(`${provider} has no base URL, so it cannot transcribe.`);
    if (problem === "provider_cannot_transcribe") throw new Error(`${provider} does not speak the OpenAI API, so it cannot transcribe here.`);
    await writeSpeechBackendConfig({ provider, model });
    await setServiceOptIn("speech", false);
    return;
  }

  // Back to the default on one's own model: nothing for images, whisper for
  // voice, the chat's model for the look-back.
  if (choice.service === "images") await writeImageBackendConfig(null);
  if (choice.service === "speech") await writeSpeechBackendConfig(null);
  await setServiceOptIn(choice.service, false);
}

export interface EggentServicesState {
  /** Whether the included model could serve each service here, and under what name. */
  managed: { label: string; images: boolean; speech: boolean; learning: boolean };
  images: { use: "eggent" | "provider" | "off"; automatic: boolean; providerId?: string; model?: string; reason?: string };
  speech: SpeechTranscriptionState;
  learning: { use: "eggent" | "chat"; automatic: boolean };
  imageProviders: Array<{ id: string; name: string }>;
  speechProviders: Array<{ id: string; name: string }>;
}

/** Everything the settings screen and the agent need to say who does what. */
async function getServicesState(
  displayName: (provider: string) => string,
  images: ImageGenerationState
): Promise<EggentServicesState> {
  const [auth, modelLock, optIns, imageConfig, speech, managedProvider] = await Promise.all([
    readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({})),
    getEggentAiModelLockState(),
    readServiceOptIns(),
    readImageBackendConfig(),
    getSpeechTranscriptionState(),
    getManagedProviderId(),
  ]);
  const usableImages = images.enabled ? {} : { reason: images.reason };
  return {
    managed: {
      label: modelLock.label,
      images: await managedImagesUsable(auth),
      speech: Boolean(await managedSpeechTarget()),
      learning: Boolean(managedProvider),
    },
    images: modelLock.locked || optIns.images
      ? { use: "eggent", automatic: modelLock.locked, ...usableImages }
      : imageConfig
        ? { use: "provider", automatic: false, providerId: imageConfig.provider, model: imageConfig.model, ...usableImages }
        : { use: "off", automatic: true },
    speech,
    learning: modelLock.locked || optIns.learning
      ? { use: "eggent", automatic: modelLock.locked }
      : { use: "chat", automatic: true },
    imageProviders: imageProviderChoices(auth, displayName),
    speechProviders: await speechProviderChoices(auth, displayName),
  };
}

/**
 * Providers that can draw: connected with a key of their own.
 *
 * An image request carries that key, so a subscription signed in with OAuth -
 * which has none - could be picked and then fail on the first picture.
 */
function imageProviderChoices(
  auth: Record<string, StoredCredentialRecord>,
  displayName: (provider: string) => string
): Array<{ id: string; name: string }> {
  return Object.entries(auth)
    .filter(([provider, credential]) =>
      provider !== "eggent-ai" &&
      credential?.type === "api_key" &&
      typeof credential.key === "string" &&
      Boolean(credential.key.trim()) &&
      !credential.key.startsWith("eggw_"))
    .map(([provider]) => ({ id: provider, name: displayName(provider) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Providers that can take a recording: connected with a key, speaking OpenAI's API. */
async function speechProviderChoices(
  auth: Record<string, StoredCredentialRecord>,
  displayName: (provider: string) => string
): Promise<Array<{ id: string; name: string }>> {
  const choices: Array<{ id: string; name: string }> = [];
  for (const provider of Object.keys(auth)) {
    if (provider === "eggent-ai" || auth[provider]?.key?.startsWith("eggw_")) continue;
    if (await speechProviderProblem(provider, auth)) continue;
    choices.push({ id: provider, name: displayName(provider) });
  }
  return choices.sort((a, b) => a.name.localeCompare(b.name));
}

async function writeAuthJson(content: Record<string, StoredCredentialRecord>): Promise<void> {
  const filePath = getPiAuthPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => undefined);
}

export async function setPiApiKeyCredential(provider: string, apiKey: string, env?: Record<string, string>): Promise<void> {
  if ((await getEggentAiModelLockState()).locked) {
    throw new Error("Provider credentials are managed by Eggent AI for this workspace.");
  }

  const auth = await readAuthJson();
  auth[provider] = env ? { type: "api_key", key: apiKey, env } : { type: "api_key", key: apiKey };
  await writeAuthJson(auth);
}

export async function deletePiCredential(provider: string): Promise<void> {
  if ((await getEggentAiModelLockState()).locked) {
    throw new Error("Provider credentials are managed by Eggent AI for this workspace.");
  }

  const auth = await readAuthJson();
  // The managed gateway token is not the user's to delete, and deleting it is
  // unrecoverable from inside the workspace: it also backs image generation and
  // is the only way back to the included model. Switching away from Eggent AI
  // already unlocks the model choice without touching this credential.
  const key = auth[provider]?.key;
  if (typeof key === "string" && key.startsWith("eggw_")) {
    throw new Error(
      "This is the included Eggent AI credential and cannot be removed here. Pick another provider to stop using it; it stays available so you can switch back."
    );
  }
  delete auth[provider];
  await writeAuthJson(auth);
}

export async function getPiModelRuntime(): Promise<ModelRuntime> {
  const ModelRuntime = getPiSdkExport<{ create?: (options: { authPath: string; modelsPath: string }) => Promise<ModelRuntime> }>("ModelRuntime");
  if (typeof ModelRuntime.create !== "function") {
    throw new Error('Eggent runtime SDK export "ModelRuntime.create" is unavailable.');
  }
  return ModelRuntime.create({ authPath: getPiAuthPath(), modelsPath: getPiModelsPath() });
}

/**
 * Fetch every provider's current model list into the agent directory.
 *
 * The runtime built for a request is created offline on purpose - a chat turn
 * must not wait on a catalog fetch - and nothing else refreshes it, so a
 * workspace would only ever know the models frozen into the SDK it was built
 * with. A model saved from outside that list then stops resolving and is
 * quietly answered by another one. This is the only place allowed to go to the
 * network for it, and it is called away from the request path.
 */
export async function refreshPiModelCatalog(): Promise<{ providers: number; models: number }> {
  const ModelRuntime = getPiSdkExport<{
    create?: (options: { authPath: string; modelsPath: string; allowModelNetwork?: boolean }) => Promise<ModelRuntime>;
  }>("ModelRuntime");
  if (typeof ModelRuntime.create !== "function") {
    throw new Error('Eggent runtime SDK export "ModelRuntime.create" is unavailable.');
  }
  const runtime = await ModelRuntime.create({
    authPath: getPiAuthPath(),
    modelsPath: getPiModelsPath(),
    allowModelNetwork: true,
  });
  const models = (await getPiModelRegistry(runtime)).getAll();
  return { providers: new Set(models.map((model) => model.provider)).size, models: models.length };
}

export async function getPiModelRegistry(modelRuntime?: ModelRuntime): Promise<ModelRegistry> {
  const runtime = modelRuntime || await getPiModelRuntime();
  const ModelRegistry = getPiSdkExport<{ new(runtime: ModelRuntime): ModelRegistry }>("ModelRegistry");
  return new ModelRegistry(runtime);
}

export async function readPiModelsJson(): Promise<string> {
  try {
    return await fs.readFile(getPiModelsPath(), "utf-8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return JSON.stringify({ providers: {} }, null, 2);
    }
    throw error;
  }
}

export async function writePiModelsJson(content: string): Promise<string> {
  if ((await getEggentAiModelLockState()).locked) {
    throw new Error("Model settings are managed by Eggent AI for this workspace.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content.trim() ? content : JSON.stringify({ providers: {} }));
  } catch {
    throw new Error("models.json must be valid JSON.");
  }

  const normalized = JSON.stringify(parsed, null, 2);
  const filePath = getPiModelsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, normalized, "utf-8");
  return normalized;
}

/** Streaming APIs the runtime can speak, from the provider docs. */
const SUPPORTED_PROVIDER_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "mistral-conversations",
  "google-generative-ai",
  "google-vertex",
  "bedrock-converse-stream",
]);

const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Add or replace one custom provider in models.json, keeping the rest of the
 * file intact.
 *
 * Adding a provider is preparation, not a switch: it changes nothing about
 * which model answers, so it is allowed while the workspace is still on the
 * included model. Use switchToModelProvider to actually move onto it.
 *
 * The API key never goes into models.json. Credentials belong in auth.json,
 * which is written 0600 and is where the runtime looks them up by provider id.
 */
/**
 * Ask the workspace's current provider why it is answering with nothing.
 *
 * Returns null when there is nothing to say — no provider selected, or the
 * provider answered normally and the emptiness came from somewhere else.
 */
export async function diagnoseCurrentProvider(): Promise<
  (ProviderProbe & { provider: string; model?: string; localOnly: boolean }) | null
> {
  try {
    const settings = await getPiSettingsState();
    const provider = settings.defaultProvider?.trim();
    if (!provider) return null;
    const model = settings.defaultModel?.trim() || undefined;
    const baseUrl = await providerBaseUrl(provider);
    if (!baseUrl) return null;

    const localOnly = isLocalOnlyBaseUrl(baseUrl);
    if (localOnly) {
      return { ok: false, reason: "unreachable", provider, model, localOnly: true };
    }

    // Only ask providers that speak the dialect the probe knows. Guessing at an
    // Anthropic or Vertex endpoint the OpenAI way answers 401 for a key that is
    // fine, and naming the wrong cause is worse than admitting we do not know.
    if (!canProbeProviderApi(await providerApi(provider))) {
      return { ok: false, reason: "not_checked", provider, model, localOnly: false };
    }

    const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));
    const stored = auth[provider] as { key?: unknown } | undefined;
    const apiKey = typeof stored?.key === "string" ? stored.key : undefined;

    const probe = await probeModelProvider({ baseUrl, apiKey, model });
    return { ...probe, provider, model, localOnly: false };
  } catch {
    return null;
  }
}

export async function upsertCustomModelProvider(params: {
  id: string;
  baseUrl: string;
  models: string[];
  api?: string;
  apiKey?: string;
  env?: Record<string, string>;
  /** Which models accept pictures: all, none, or these ids. Left out, the provider's own list decides. */
  images?: boolean | string[];
}): Promise<{
  provider: string;
  models: string[];
  /** The registered models that will be sent pictures. */
  imageModels: string[];
  /** Where imageModels came from: what the caller said, the provider's list, or nothing known. */
  imageSource: "given" | "provider" | "unknown";
  /** How many of the registered models got their context window from the provider's list. */
  contextKnown: number;
  hasKey: boolean;
  api: string;
  localOnly: boolean;
  check: ProviderProbe;
}> {
  if (isManagedAiEnforced()) {
    throw new Error(
      `Model selection is managed for this workspace. To use your own provider, run Eggent self-hosted: ${selfHostedDocsUrl()}`
    );
  }

  const id = params.id.trim().toLowerCase();
  if (!PROVIDER_ID_REGEX.test(id)) {
    throw new Error(
      "Provider id may contain only lowercase letters, numbers, dots, underscores and hyphens, and must start with a letter or number."
    );
  }
  const managedProviderId = await getManagedProviderId();
  if (id === "eggent-ai" || (managedProviderId && id === managedProviderId)) {
    throw new Error(`"${id}" is the included provider and cannot be redefined here.`);
  }

  const baseUrl = params.baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error("baseUrl must start with http:// or https://.");
  }

  const api = (params.api?.trim() || "openai-completions").toLowerCase();
  if (!SUPPORTED_PROVIDER_APIS.has(api)) {
    throw new Error(`Unsupported api "${api}". Supported: ${[...SUPPORTED_PROVIDER_APIS].join(", ")}.`);
  }

  const models = params.models.map((model) => model.trim()).filter(Boolean);
  if (models.length === 0) {
    throw new Error("At least one model id is required.");
  }

  const apiKey = params.apiKey?.trim();
  const auth = await readAuthJson().catch((): Record<string, StoredCredentialRecord> => ({}));
  if (apiKey) {
    auth[id] = params.env ? { type: "api_key", key: apiKey, env: params.env } : { type: "api_key", key: apiKey };
    await writeAuthJson(auth);
  }

  // hasKey answers "can this provider authenticate", not "did this call carry a
  // key". Reporting the argument meant re-registering a provider to check on it
  // came back as "registered without a key" while the key sat in auth.json, and
  // the agent went looking for a problem that was not there.
  const stored = auth[id] as { key?: unknown } | undefined;
  const hasKey = Boolean(apiKey) || Boolean(typeof stored?.key === "string" && stored.key.trim());

  // Probed before models.json is written, because the provider's list is also
  // the best word on which models can see pictures.
  const effectiveKey = apiKey || (typeof stored?.key === "string" ? stored.key : undefined);
  const localOnly = isLocalOnlyBaseUrl(baseUrl);
  const check = localOnly || !canProbeProviderApi(api)
    ? ({ ok: false, reason: "not_checked" } as ProviderProbe)
    : await probeModelProvider({ baseUrl, apiKey: effectiveKey, model: models[0] });

  // The runtime treats a model with no `input` as text-only and drops every
  // picture sent to it, so a vision model registered by id alone could not read
  // a single drawing. A model marked for pictures that cannot take them fails
  // loudly instead, which is why nothing is guessed: the caller says, or the
  // provider's list does, or the model stays text-only.
  const { imageModels, imageSource } = resolveImageModels(models, params.images, check);
  const withImages = new Set(imageModels);

  const parsed = readJsonRecord(await readPiModelsJson());
  const providers = parsed.providers && typeof parsed.providers === "object" && !Array.isArray(parsed.providers)
    ? { ...(parsed.providers as Record<string, unknown>) }
    : {};
  // A model registered by id alone gets the runtime's default window of 128k,
  // whatever it really holds, and the screen then reports that guess as the
  // model's size. Where the provider's list states a window it is kept;
  // where it does not, the default stays.
  const contextWindows = check.contextWindows ?? {};
  providers[id] = {
    baseUrl,
    api,
    models: models.map((model) => ({
      id: model,
      ...(withImages.has(model) ? { input: ["text", "image"] } : {}),
      ...(contextWindows[model] ? { contextWindow: contextWindows[model] } : {}),
    })),
  };

  const filePath = getPiModelsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify({ ...parsed, providers }, null, 2)}\n`, "utf-8");

  const contextKnown = models.filter((model) => contextWindows[model]).length;
  return { provider: id, models, imageModels, imageSource, contextKnown, hasKey, api, localOnly, check };
}

function resolveImageModels(
  models: string[],
  images: boolean | string[] | undefined,
  check: ProviderProbe
): { imageModels: string[]; imageSource: "given" | "provider" | "unknown" } {
  if (images === true) return { imageModels: [...models], imageSource: "given" };
  if (images === false) return { imageModels: [], imageSource: "given" };
  if (Array.isArray(images)) {
    const given = new Set(images.map((model) => model.trim()));
    return { imageModels: models.filter((model) => given.has(model)), imageSource: "given" };
  }
  if (check.describesInputs) {
    const listed = new Set(check.imageModels || []);
    return { imageModels: models.filter((model) => listed.has(model)), imageSource: "provider" };
  }
  return { imageModels: [], imageSource: "unknown" };
}

/**
 * Move the workspace onto a provider it already has a credential for.
 *
 * Leaving the included model unlocks the choice but blanks the default, so a
 * switch that then fails validation would leave the workspace with no model at
 * all. The lock is therefore restored when the selection does not go through.
 */
export async function switchToModelProvider(
  provider: string,
  model: string,
  cwd = process.cwd()
): Promise<Awaited<ReturnType<typeof getPiSettingsState>>> {
  // The included provider is chosen by model, not switched off and back on.
  // Cycling the lock put the workspace on the default and reported success,
  // so an agent asked for one included model said it had switched and had not.
  // Ahead of the enforcement check: choosing among the included models is
  // allowed wherever the picker allows it.
  const managedProvider = await getManagedProviderId();
  if (managedProvider && (provider === managedProvider || provider === "eggent-ai")) {
    if (!(await getEggentAiModelLockState(cwd)).locked) {
      await enableEggentAiModelLock(cwd);
    }
    return await updatePiModelDefaults({ provider: managedProvider, model }, cwd);
  }

  if (isManagedAiEnforced()) {
    throw new Error(
      `Model selection is managed for this workspace. To use your own model, run Eggent self-hosted: ${selfHostedDocsUrl()}`
    );
  }

  const wasLocked = (await getEggentAiModelLockState(cwd)).locked;
  if (wasLocked) {
    // Projects are moved off the included model only once the switch has gone
    // through: a refused one puts the lock back, and should leave them as they were.
    await disableEggentAiModelLock(cwd, { keepProjects: true });
  }

  try {
    const state = await updatePiModelDefaults({ provider, model }, cwd);
    if (wasLocked) await releaseProjectsFromManagedModel();
    return state;
  } catch (error) {
    if (wasLocked) {
      await enableEggentAiModelLock(cwd).catch(() => undefined);
    }
    throw error;
  }
}

export function getPiSettingsManager(cwd = process.cwd()): SettingsManager {
  const SettingsManager = getPiSdkExport<{ create?: (cwd: string, agentDir?: string) => SettingsManager }>("SettingsManager");
  if (typeof SettingsManager.create !== "function") {
    throw new Error('Eggent runtime SDK export "SettingsManager.create" is unavailable.');
  }
  return SettingsManager.create(cwd, getPiAgentDir());
}

/**
 * Whether this deployment forbids switching away from the managed model at all.
 *
 * Self-hosted Eggent never sets this, so the OSS behaviour is unchanged: the
 * managed lock stays advisory and the user can always opt out. A managed
 * deployment sets EGGENT_MANAGED_AI_ENFORCED=true, and then the lock cannot be
 * lifted from inside the workspace.
 */
export function isManagedAiEnforced(): boolean {
  return isTruthyEnv(process.env.EGGENT_MANAGED_AI_ENFORCED);
}

/** Where users should go to run Eggent with their own model. */
export function selfHostedDocsUrl(): string {
  return process.env.EGGENT_SELF_HOSTED_DOCS_URL?.trim() || "https://github.com/eggent-ai/eggent";
}

/**
 * Free-form text supplied by whoever operates this deployment, injected into the
 * agent's context verbatim.
 *
 * Eggent itself has no opinion about what belongs here. A hosted deployment may
 * describe its terms, where to pay, or who to contact; self-hosted Eggent
 * normally leaves it unset, in which case no such block exists at all. Keeping
 * the text outside the codebase is what lets one binary serve both.
 */
export function deploymentContext(): string | undefined {
  const raw = process.env.EGGENT_DEPLOYMENT_CONTEXT?.trim();
  if (!raw) return undefined;
  // Operators write this in an .env file, so allow the usual escaped newlines.
  return raw.replace(/\\n/g, "\n").slice(0, 4000);
}

/**
 * One short line the operator wants shown to the user on an empty chat.
 *
 * Separate from {@link deploymentContext} on purpose: that text is addressed to
 * the model and reads like instructions, which is not something to put in front
 * of a person. Unset means nothing is rendered.
 */
export function deploymentNotice(): string | undefined {
  const raw = process.env.EGGENT_DEPLOYMENT_NOTICE?.trim();
  if (!raw) return undefined;
  return raw.replace(/\\n/g, "\n").slice(0, 500);
}

export interface EggentAiModelLockState {
  locked: boolean;
  label: string;
  /** True when the lock cannot be lifted from inside this workspace. */
  enforced: boolean;
  /** Where to send users who want to run their own model. Only set when enforced. */
  selfHostedUrl?: string;
}

/** What became of an attempt to point the workspace at a provider's model. */
export interface DefaultModelSelection {
  /** False means the workspace still answers on whatever it answered on before. */
  switched: boolean;
  /** The provider asked for, or the one selected when switched is true. */
  provider?: string;
  /** The model now in effect. Only set when switched is true. */
  model?: string;
  /** Why nothing was selected. Absent when switched is true. */
  reason?: "model_locked" | "no_available_model";
}

export async function getEggentAiModelLockState(cwd = process.cwd()): Promise<EggentAiModelLockState> {
  const label = eggentAiModelLabel();

  // Checked before the override file on purpose: an enforced deployment must not
  // be unlockable by writing eggent-ai-lock.json from inside the workspace.
  if (isManagedAiEnforced()) {
    return { locked: true, label, enforced: true, selfHostedUrl: selfHostedDocsUrl() };
  }

  const override = await readEggentAiLockOverride();
  if (override.disabled === true) return { locked: false, label, enforced: false };

  if (isTruthyEnv(process.env.EGGENT_AI_MODEL_LOCKED) || isTruthyEnv(process.env.EGGENT_MANAGED_AI_LOCKED)) {
    return { locked: true, label, enforced: false };
  }

  const settingsManager = getPiSettingsManager(cwd);
  const defaultProvider = settingsManager.getDefaultProvider();
  if (!defaultProvider) return { locked: false, label, enforced: false };

  const auth: Record<string, StoredCredentialRecord> = await readAuthJson().catch(() => ({}));
  const key = auth[defaultProvider]?.key;
  if (typeof key === "string" && key.startsWith("eggw_")) {
    return { locked: true, label, enforced: false };
  }

  return { locked: false, label, enforced: false };
}

/**
 * The managed gateway token this workspace was provisioned with.
 *
 * It normally lives in auth.json, but that file is user-editable and the
 * credential can be lost - by a disconnect, by overwriting the entry with
 * something else, by hand. The deployment also passes the same token in the
 * environment, so the workspace can always recover its own included access
 * instead of asking the user for a key they were never given.
 */
function managedTokenFromEnv(): string | null {
  const candidates = [process.env.EGGENT_MANAGED_AI_TOKEN, process.env.EGGENT_USAGE_API_TOKEN];
  for (const candidate of candidates) {
    const token = candidate?.trim();
    if (token && token.startsWith("eggw_")) return token;
  }
  return null;
}

/** Whether the workspace can be put back on the included model at all. */
/**
 * The gateway credential, wherever it lives.
 *
 * auth.json first, because that is where provisioning puts it and where a
 * repair puts it back; the environment second, for a workspace whose auth.json
 * lost it. Used to ask the deployment which models it offers, which is the one
 * call core makes to the gateway that is not a chat turn.
 */
export async function getManagedGatewayToken(): Promise<string> {
  const auth: Record<string, StoredCredentialRecord> = await readAuthJson().catch(() => ({}));
  for (const record of Object.values(auth)) {
    if (typeof record?.key === "string" && record.key.startsWith("eggw_")) return record.key;
  }
  return managedTokenFromEnv() || "";
}

export async function managedCredentialRecoverable(): Promise<boolean> {
  return Boolean((await getManagedProviderId()) || managedTokenFromEnv());
}

/**
 * Put the managed token back into auth.json when it is missing.
 *
 * Overwrites whatever sits under the managed provider id: if it is not the
 * gateway token, it cannot serve the included model anyway.
 */
async function restoreManagedCredential(): Promise<string | null> {
  const existing = await getManagedProviderId();
  if (existing) return existing;
  const token = managedTokenFromEnv();
  if (!token) return null;
  const auth = await readAuthJson();
  auth["eggent-ai"] = { type: "api_key", key: token } as never;
  await writeAuthJson(auth);
  return "eggent-ai";
}

/** The included model as it is described to the runtime. */
export const MANAGED_MODEL_CONTEXT_WINDOW = CATALOG_CONTEXT_WINDOW;
export const MANAGED_MODEL_MAX_TOKENS = CATALOG_MAX_TOKENS;

/**
 * Where the included model is served from, for rebuilding its models.json entry.
 *
 * A managed deployment can state it outright. Failing that it is derived from
 * the usage endpoint, which every managed workspace already carries and which
 * sits on the same host as the gateway - so the repair below works on
 * workspaces provisioned before the explicit variable existed, without waiting
 * for a new .env to reach all of them.
 */
function managedProviderBaseUrl(): string | null {
  const explicit = process.env.EGGENT_AI_MODEL_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const usage = process.env.EGGENT_USAGE_API_URL?.trim();
  if (!usage) return null;
  try {
    return `${new URL(usage).origin}/v1`;
  } catch {
    return null;
  }
}

export interface ManagedProviderRepair {
  /** True when the included model had to be written back into models.json. */
  repaired: boolean;
  /** Set when the previous models.json could not be parsed and was set aside. */
  backupPath?: string;
}

/**
 * Put the included model back into models.json when its entry is gone or broken.
 *
 * The entry is written once at provisioning into a file the settings screen
 * lets people edit and replace wholesale. Losing it leaves a workspace holding
 * a valid gateway token and no model to run it on, and nothing inside the
 * workspace could put it back: the settings screen showed the included model as
 * connected while every chat answered "no model is selected".
 *
 * Only this one key is rewritten. Providers the user connected themselves are
 * carried across untouched, credentials are not touched at all, and a
 * models.json that does not parse is set aside rather than merged into nothing,
 * so nobody's own configuration is lost to the repair.
 */
/**
 * The included provider as models.json describes it.
 *
 * One entry per model the deployment offers, so the picker has something to
 * pick from. With no catalog yet - a workspace that has never reached the
 * gateway, or a self-hosted one - it falls back to the single entry this file
 * has always written, whose id is the provider id. That id is what every
 * workspace provisioned before the catalog carries in its settings, which is
 * why the fallback has to stay: without it such a workspace would hold a
 * saved model that resolves to nothing.
 */
function managedProviderEntry(
  providerId: string,
  baseUrl: string,
  api: string,
  catalog: ManagedCatalogModel[]
): Record<string, unknown> {
  const label = eggentAiModelLabel();
  // Only what this workspace can use right now. A model left out of the
  // registry cannot be chosen, saved or answered with, which is the same rule
  // that keeps embeddings out of a chat - and it holds against a hand-edited
  // settings.json as well as against the picker.
  const text = usableManagedTextModels(catalog);
  const models = text.length > 0
    ? text.map((model) => ({
        id: model.id,
        name: model.name,
        input: model.input.length > 0 ? model.input : ["text"],
        contextWindow: model.contextWindow || MANAGED_MODEL_CONTEXT_WINDOW,
        maxTokens: model.maxTokens || MANAGED_MODEL_MAX_TOKENS,
        ...(model.reasoning ? { reasoning: true } : {}),
        // The deployment's own price per million, so the runtime can say what
        // each call cost. Still the gateway's figure, never one of core's.
        ...(model.price
          ? {
              cost: {
                input: model.price.input,
                output: model.price.output,
                cacheRead: model.price.cacheRead,
                cacheWrite: model.price.cacheWrite,
              },
            }
          : {}),
        // A model the deployment serves in another dialect than the rest.
        ...(model.api ? { api: model.api } : {}),
      }))
    : [{
        id: providerId,
        name: label,
        input: ["text", "image"],
        contextWindow: MANAGED_MODEL_CONTEXT_WINDOW,
        maxTokens: MANAGED_MODEL_MAX_TOKENS,
      }];
  return { name: label, baseUrl, api, models };
}

/**
 * Bring models.json and the saved model in step with a freshly fetched catalog.
 *
 * Called after a refresh, never from a request. Two things have to happen
 * together: the provider entry gains the models on offer, and a workspace whose
 * settings still name the old single entry - the provider id - is moved onto
 * the catalog's default. Doing only the first would leave that workspace with a
 * saved model the registry no longer holds, which is the exact failure the
 * catalog refresh work was about.
 */
export async function syncManagedProviderCatalog(cwd = process.cwd()): Promise<{ models: number; movedTo?: string }> {
  const providerId = await getManagedProviderId();
  if (!providerId) return { models: 0 };
  const catalog = await readManagedCatalog();
  const text = usableManagedTextModels(catalog);
  if (text.length === 0) return { models: 0 };

  const repair = await restoreManagedProviderEntry(providerId);
  void repair;

  const settingsManager = getPiSettingsManager(cwd);
  if (settingsManager.getDefaultProvider() !== providerId) return { models: text.length };
  const saved = settingsManager.getDefaultModel();
  if (saved && text.some((model) => model.id === saved)) return { models: text.length };
  // The provider id from before the catalog, a model since withdrawn, or one
  // the deployment no longer offers this workspace. None of them resolves, so
  // name the workspace's default outright - which the deployment chooses.
  const fallback = managedDefaultTextModel(catalog);
  if (!fallback) return { models: text.length };
  settingsManager.setDefaultModel(fallback.id);
  await settingsManager.flush();
  return { models: text.length, movedTo: fallback.id };
}

async function restoreManagedProviderEntry(providerId: string): Promise<ManagedProviderRepair> {
  const baseUrl = managedProviderBaseUrl();
  if (!baseUrl) {
    throw new Error("This deployment does not say where the included model is served from.");
  }
  // The Responses dialect, because `/v1/chat/completions` refuses tools and
  // reasoning in the same request - "Function tools with reasoning_effort are
  // not supported" - and an agent turn always carries tools. That refusal took
  // the whole product down once. `EGGENT_AI_MODEL_API` is the way back without
  // a rebuild if this ever needs one.
  const api = process.env.EGGENT_AI_MODEL_API?.trim().toLowerCase() || "openai-responses";
  const entry = managedProviderEntry(providerId, baseUrl, api, await readManagedCatalog());

  const raw = await readPiModelsJson();
  let parsed: Record<string, unknown> = {};
  let backupPath: string | undefined;
  try {
    parsed = readJsonRecord(raw);
  } catch {
    // Hand-edited into invalid JSON. There is nothing to merge with, so keep the
    // file instead of overwriting it and say where it went.
    backupPath = `${getPiModelsPath()}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await fs.writeFile(backupPath, raw, "utf-8").catch(() => undefined);
  }

  const providersValue = parsed.providers;
  const providers = providersValue && typeof providersValue === "object" && !Array.isArray(providersValue)
    ? { ...(providersValue as Record<string, unknown>) }
    : {};
  const current = providers[providerId];
  const alreadyCorrect = !backupPath && JSON.stringify(current) === JSON.stringify(entry);
  if (alreadyCorrect) return { repaired: false };

  providers[providerId] = entry;
  const filePath = getPiModelsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify({ ...parsed, providers }, null, 2)}\n`, "utf-8");
  return { repaired: true, backupPath };
}

/**
 * The provider backed by the managed gateway credential, identified by its
 * `eggw_` token prefix. Returns null when no managed credential is present.
 */
/**
 * What a run should use when neither the project nor the workspace named a model.
 *
 * Never the managed one. Leaving the included model is a deliberate act, but the
 * gateway credential stays behind on purpose, so "first available model" put the
 * workspace straight back on it: settings said disconnected while every chat
 * answer still came from the included model and still spent included credits.
 * With no other provider connected there is no fallback at all, and the run says
 * no model is selected instead of quietly choosing one.
 */
export async function fallbackRuntimeModel<T extends { provider: string }>(models: T[]): Promise<T | undefined> {
  const managedProvider = await getManagedProviderId();
  if (!managedProvider) return models[0];
  return models.find((model) => model.provider !== managedProvider);
}

export async function getManagedProviderId(): Promise<string | null> {
  const auth: Record<string, StoredCredentialRecord> = await readAuthJson().catch(() => ({}));
  for (const [providerId, record] of Object.entries(auth)) {
    if (typeof record?.key === "string" && record.key.startsWith("eggw_")) return providerId;
  }
  return null;
}

/**
 * Whether a provider is the included model's, under whichever id it was
 * provisioned. Whatever answers on it is reported by its label - including a
 * single project that chose it while the workspace is on its own provider.
 */
export async function isManagedProviderId(provider?: string | null): Promise<boolean> {
  if (!provider) return false;
  return provider === "eggent-ai" || provider === (await getManagedProviderId());
}

/**
 * The currency the runtime's cost figures for this model are in.
 *
 * The included models are priced by the deployment in the unit the balance is
 * counted in; every other provider's prices come from the runtime's own
 * catalog, which publishes them in dollars. Undefined when this model has no
 * price at all, so nothing is shown rather than a figure in the wrong unit.
 */
export async function costCurrencyFor(provider?: string | null, modelId?: string | null): Promise<string | undefined> {
  if (!provider) return undefined;
  if (await isManagedProviderId(provider)) {
    const catalog = await readManagedTextCatalog().catch(() => [] as ManagedCatalogModel[]);
    const price = catalog.find((model) => model.id === modelId)?.price;
    return price ? price.currency || "EUR" : undefined;
  }
  // A sign-in to a plan of the provider's own (an OAuth credential) is not
  // charged per token: the runtime still prices the calls at the API's list
  // rates, and showing that figure would tell the person they paid it.
  const stored = await readAuthJson().catch(() => ({} as Record<string, StoredCredentialRecord>));
  if (stored[provider]?.type === "oauth") return undefined;
  return "USD";
}

export async function disableEggentAiModelLock(
  cwd = process.cwd(),
  options: { keepProjects?: boolean } = {}
): Promise<void> {
  if (isManagedAiEnforced()) {
    throw new Error(
      `Model selection is managed for this workspace. To use your own model or provider, run Eggent self-hosted: ${selfHostedDocsUrl()}`
    );
  }
  await writeEggentAiLockOverride({ disabled: true });
  // Leaving is leaving. Whatever was turned back on for images, voice or the
  // look-back the last time this workspace was away is off again, and a project
  // put on one of the included models follows the workspace's own model from
  // now on: without this both kept spending the balance of a workspace whose
  // owner had just walked away from it. Each can be turned back on in Settings.
  await clearServiceOptIns();
  if (!options.keepProjects) await releaseProjectsFromManagedModel();
  // The managed gateway credential stays in auth.json: it is the way back, and
  // what serves any of those services when one is turned on again.
  const settingsManager = getPiSettingsManager(cwd);
  if (settingsManager.getDefaultProvider() === "eggent-ai") {
    settingsManager.setDefaultProvider("");
    settingsManager.setDefaultModel("");
    await settingsManager.flush();
  }
}

/**
 * Put the workspace back on the included Eggent AI model.
 *
 * Switching to your own provider only sets an override file; the managed
 * credential stays. Without this there was no way back short of editing files
 * on disk, and the settings screen offered an empty API-key box for a
 * credential the workspace already had.
 */
export async function enableEggentAiModelLock(cwd = process.cwd()): Promise<ManagedProviderRepair> {
  const managedProvider = (await getManagedProviderId()) || (await restoreManagedCredential());
  if (!managedProvider) {
    throw new Error("This workspace has no Eggent AI credential to switch back to.");
  }
  // Coming back needs both halves of the included model: the credential, put
  // back above, and its description in models.json, put back here. Repairing
  // before anything is changed means a repair that cannot run leaves the
  // workspace exactly as it was.
  const repair = await restoreManagedProviderEntry(managedProvider);

  // The model id, never the display label: settings.json is matched against the
  // registry by exact id, and a label that matches nothing silently falls back
  // to whatever model happens to be first - which is some other provider.
  const modelRuntime = await getPiModelRuntime();
  const modelRegistry = await getPiModelRegistry(modelRuntime);
  await modelRegistry.refresh();
  // The catalog's default, not whatever the registry happens to list first:
  // with several models under one provider "first" is an accident of file
  // order, and it decides what every workspace coming back is put on.
  const managedModels = modelRegistry.getAll().filter((model) => model.provider === managedProvider);
  const preferredId = managedDefaultTextModel(await readManagedCatalog())?.id;
  const managedModel = (preferredId && managedModels.find((model) => model.id === preferredId)) || managedModels[0];
  // Never fall back to the provider id here. Writing it into defaultModel is
  // what turned a lost models.json entry into a workspace that reported the
  // included model as selected and then had nothing to answer with.
  if (!managedModel) {
    throw new Error("The included model could not be restored for this workspace.");
  }

  await removeEggentAiLockOverride();
  // Back on the included model everything uses it again, so nothing turned on
  // while away is worth keeping - and keeping it would carry it into the next
  // time the workspace leaves, which is the one place it must not be.
  await clearServiceOptIns();
  const settingsManager = getPiSettingsManager(cwd);
  settingsManager.setDefaultProvider(managedProvider);
  settingsManager.setDefaultModel(managedModel.id);
  await settingsManager.flush();
  return repair;
}

/**
 * Put every project that names an included model back on the workspace's model.
 *
 * The file keeps the provider and model it named, the way the settings form
 * remembers a last pick, so turning the project back onto the included model is
 * the same two clicks it always was. A failure here must not stop the switch it
 * is part of, so it is logged and left.
 */
async function releaseProjectsFromManagedModel(): Promise<void> {
  try {
    const managed = await getManagedProviderId();
    const released = await followWorkspaceModelWhere(
      (provider) => provider === "eggent-ai" || (Boolean(managed) && provider === managed)
    );
    if (released.length > 0) {
      console.log(`[eggent] left the included model: ${released.length} project(s) now follow the workspace model`);
    }
  } catch (error) {
    console.warn("[eggent] could not move projects off the included model:", error instanceof Error ? error.message : error);
  }
}

export async function getPiSettingsState(cwd = process.cwd()) {
  const settingsManager = getPiSettingsManager(cwd);
  const globalSettings = settingsManager.getGlobalSettings();
  return {
    settingsFile: path.join(getPiAgentDir(), "settings.json"),
    defaultProvider: settingsManager.getDefaultProvider(),
    defaultModel: settingsManager.getDefaultModel(),
    defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
    globalSettings,
  };
}

/**
 * Change the model - and only the model - while the workspace is on Eggent AI.
 *
 * Returns the new settings when it applied, null when the request was for
 * something else, so the caller can refuse that the way it always did. A model
 * the deployment does not serve is refused by name rather than ignored: a
 * silent no-op here is what makes a saved setting and a live one differ.
 */
/**
 * Why a model cannot be chosen here, in words the person can act on.
 *
 * An unavailable model carries the deployment's own sentence and link; this
 * workspace does not know the reason and must not guess at one. Whoever asked -
 * the picker, a settings form, the agent on somebody's behalf - gets that
 * sentence rather than "does not offer", which reads like a model that does not
 * exist.
 */
async function managedModelRefusal(model: string): Promise<string> {
  const listed = (await readManagedCatalog()).find((entry) => entry.kind === "text" && entry.id === model);
  if (listed && listed.available === false) {
    const reason = listed.note || `${listed.name} is not available in this workspace right now.`;
    return listed.manage ? `${reason} ${listed.manage.label}: ${listed.manage.url}` : reason;
  }
  return `${eggentAiModelLabel()} does not offer a model called "${model}" in this workspace.`;
}

function includedModelRefreshEnabled(): boolean {
  const raw = process.env.EGGENT_MODEL_CATALOG_REFRESH?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/**
 * Fetch the included model list now and apply it. True when a list arrived.
 *
 * For the few places a person is looking at the answer - the model list on
 * screen, a refused choice - and never for a chat turn, which must not wait on
 * the network. Bounded, and silent on failure: the list already on disk is
 * still a correct answer, only an older one.
 */
export async function refreshManagedCatalogNow(timeoutMs = 2500): Promise<boolean> {
  if (!includedModelRefreshEnabled()) return false;
  try {
    const token = await getManagedGatewayToken();
    if (!token) return false;
    const { models } = await refreshManagedCatalog(token, { timeoutMs });
    if (models === 0) return false;
    await syncManagedProviderCatalog();
    return true;
  } catch {
    return false;
  }
}

/** The same, only when the list on disk is older than `maxAgeMs`. */
export async function refreshManagedCatalogIfStale(maxAgeMs = 60_000): Promise<void> {
  if (!(await getManagedProviderId())) return;
  if ((await managedCatalogAgeMs()) < maxAgeMs) return;
  await refreshManagedCatalogNow();
}

async function setManagedModelWhileLocked(
  options: { provider?: string; model?: string; thinkingLevel?: string },
  cwd: string
): Promise<Awaited<ReturnType<typeof getPiSettingsState>> | null> {
  const managedProvider = await getManagedProviderId();
  if (!managedProvider) return null;
  const provider = options.provider?.trim();
  if (provider && provider !== managedProvider && provider !== "eggent-ai") return null;
  const model = options.model?.trim();
  const thinkingLevel = options.thinkingLevel?.trim();
  if (!model && !thinkingLevel) return null;

  const settingsManager = getPiSettingsManager(cwd);
  if (model) {
    const modelRuntime = await getPiModelRuntime();
    const modelRegistry = await getPiModelRegistry(modelRuntime);
    await modelRegistry.refresh();
    let available = modelRegistry.getAvailable().filter((entry) => entry.provider === managedProvider);
    if (!available.some((entry) => entry.id === model)) {
      // Listed but unavailable: look once more before refusing, because what
      // opens a model happens elsewhere and the list here may predate it.
      const listed = (await readManagedCatalog()).find((entry) => entry.kind === "text" && entry.id === model);
      if (listed && listed.available === false && (await refreshManagedCatalogNow())) {
        await modelRegistry.refresh();
        available = modelRegistry.getAvailable().filter((entry) => entry.provider === managedProvider);
      }
    }
    if (!available.some((entry) => entry.id === model)) {
      throw new Error(await managedModelRefusal(model));
    }
    settingsManager.setDefaultProvider(managedProvider);
    settingsManager.setDefaultModel(model);
  }
  if (thinkingLevel) settingsManager.setDefaultThinkingLevel(thinkingLevel as never);
  await settingsManager.flush();
  return getPiSettingsState(cwd);
}

export async function updatePiModelDefaults(options: {
  provider?: string;
  model?: string;
  thinkingLevel?: string;
}, cwd = process.cwd()) {
  if ((await getEggentAiModelLockState(cwd)).locked) {
    // Being on the included plan fixes the provider, not the model. Picking a
    // different model within it is an ordinary choice - a cheaper one to make
    // the balance last, a stronger one for hard work - and refusing it was the
    // reason a workspace on Eggent AI could not choose at all.
    const settled = await setManagedModelWhileLocked(options, cwd);
    if (settled) return settled;
    throw new Error("Model selection is managed by Eggent AI for this workspace.");
  }

  const settingsManager = getPiSettingsManager(cwd);
  const provider = options.provider?.trim();
  const model = options.model?.trim();

  // Choosing the included model back is a switch, not a sign-in. Users get here
  // by picking Eggent AI from the provider list and pressing save, and asking
  // them for an API key at that point asks for a key they were never given.
  if (provider && (provider === "eggent-ai" || provider === (await getManagedProviderId()))) {
    if (await managedCredentialRecoverable()) {
      await enableEggentAiModelLock(cwd);
      return getPiSettingsState(cwd);
    }
  }

  // A provider can be picked from the catalog long before it has a key, and
  // saving that selection used to succeed silently: every later message then
  // failed with a generic model error while the workspace looked configured.
  // Refuse the selection instead, and say what is missing.
  if (provider) {
    const modelRuntime = await getPiModelRuntime();
    const modelRegistry = await getPiModelRegistry(modelRuntime);
    await modelRegistry.refresh();
    const available = modelRegistry.getAvailable().filter((entry) => entry.provider === provider);
    if (available.length === 0) {
      const name = modelRegistry.getProviderDisplayName(provider) || provider;
      throw new Error(
        `${name} has no credentials in this workspace yet, so it cannot be made the default. Connect it first - add its API key or sign in - and then pick the model.`
      );
    }
    if (model && !available.some((entry) => entry.id === model)) {
      const name = modelRegistry.getProviderDisplayName(provider) || provider;
      throw new Error(`${name} has no available model "${model}" in this workspace.`);
    }
  }

  if (provider && model) {
    settingsManager.setDefaultModelAndProvider(provider, model);
  } else if (provider) {
    settingsManager.setDefaultProvider(provider);
  } else if (model) {
    settingsManager.setDefaultModel(model);
  }
  if (options.thinkingLevel?.trim()) {
    settingsManager.setDefaultThinkingLevel(options.thinkingLevel.trim() as never);
  }
  await settingsManager.flush();
  return getPiSettingsState(cwd);
}

/**
 * Make a provider's first usable model the workspace default, and say whether
 * that actually happened.
 *
 * Both ways of failing used to return the current settings unchanged, and every
 * caller answered 200 with them, so a key that saved but never took effect was
 * indistinguishable from one that did. The workspace kept answering on the
 * included model, and kept billing to it, while its owner believed he had moved
 * to his own - for two hours, in the case that brought this to light.
 */
export async function setPiDefaultToFirstAvailableModel(
  provider?: string,
  cwd = process.cwd()
): Promise<DefaultModelSelection> {
  const preferredProvider = provider?.trim() || undefined;

  if ((await getEggentAiModelLockState(cwd)).locked) {
    return { switched: false, provider: preferredProvider, reason: "model_locked" };
  }

  const modelRuntime = await getPiModelRuntime();
  const modelRegistry = await getPiModelRegistry(modelRuntime);
  await modelRegistry.refresh();

  const available = modelRegistry.getAvailable();
  const selected = preferredProvider
    ? available.find((model) => model.provider === preferredProvider)
    : available[0];

  if (!selected) {
    return { switched: false, provider: preferredProvider, reason: "no_available_model" };
  }

  const settingsManager = getPiSettingsManager(cwd);
  settingsManager.setDefaultModelAndProvider(selected.provider, selected.id);
  await settingsManager.flush();
  return { switched: true, provider: selected.provider, model: selected.id };
}

export async function getResolvedPiRuntimeModel(projectId?: string | null): Promise<PiRuntimeStats> {
  const normalizedProjectId = projectId?.trim() && projectId.trim() !== "none" ? projectId.trim() : undefined;
  const cwd = normalizedProjectId ? getWorkDir(normalizedProjectId) : getWorkDir(null);

  // A project set to run on a program of this computer is answered by that
  // program, and the label says so. Asked through the one function the session
  // asks, so the two cannot disagree; loaded when needed, since the engines
  // read the agent folder from this very module.
  const { resolveEngineRun } = await import("@/lib/engines/resolve");
  const engineRun = await resolveEngineRun(normalizedProjectId);
  if (engineRun) {
    return {
      model: {
        provider: engineRun.engine.label,
        id: engineRun.model.id || "default",
        name: engineRun.model.label,
      },
      engine: true,
    };
  }

  const modelRuntime = await getPiModelRuntime();
  const modelRegistry = await getPiModelRegistry(modelRuntime);
  const settingsManager = getPiSettingsManager(cwd);
  await modelRegistry.refresh();

  const availableModels = modelRegistry.getAvailable();
  const findAvailableModel = (provider?: string, modelId?: string) => {
    if (!provider || !modelId) return undefined;
    return availableModels.find((model) => model.provider === provider && model.id === modelId);
  };

  const projectModelSettings = normalizedProjectId ? await loadProjectModelSettings(normalizedProjectId) : null;
  const projectConfiguredModel = projectModelSettings && projectModelSettings.inheritsGlobal !== true
    ? findAvailableModel(
        typeof projectModelSettings.provider === "string" ? projectModelSettings.provider : undefined,
        typeof projectModelSettings.model === "string" ? projectModelSettings.model : undefined
      )
    : undefined;
  const globalConfiguredModel = findAvailableModel(settingsManager.getDefaultProvider(), settingsManager.getDefaultModel());
  const modelLock = await getEggentAiModelLockState(cwd);
  // Same rule as the session: on the managed model, resolve it from the managed
  // credential so the reported context window belongs to the model that will run.
  const managedModel = modelLock.locked
    ? await (async () => {
        const managedProvider = await getManagedProviderId();
        if (!managedProvider) return undefined;
        // The same one function the run and the settings screen resolve with.
        // Taking "the first model of the managed provider" here is what made
        // the composer report a 272k window under a model with a million: the
        // choice was ignored and the first entry answered for it.
        return pickManagedRuntimeModel({
          managedAvailable: availableModels.filter((model) => model.provider === managedProvider),
          managedProvider,
          projectChoice: projectModelSettings && projectModelSettings.inheritsGlobal !== true
            ? {
                provider: typeof projectModelSettings.provider === "string" ? projectModelSettings.provider : undefined,
                model: typeof projectModelSettings.model === "string" ? projectModelSettings.model : undefined,
              }
            : undefined,
          workspaceChoice: { provider: settingsManager.getDefaultProvider(), model: settingsManager.getDefaultModel() },
          catalogDefaultId: managedDefaultTextModel(await readManagedCatalog())?.id,
        });
      })()
    : undefined;
  const configuredModel = managedModel
    || projectConfiguredModel
    || globalConfiguredModel
    || (modelLock.locked ? availableModels[0] : await fallbackRuntimeModel(availableModels));
  // A project can run on the included model while the workspace is on its own
  // provider, and is reported under the label then too.
  const reportedAsManaged = modelLock.locked || await isManagedProviderId(configuredModel?.provider);

  return {
    model: configuredModel
      ? reportedAsManaged
        ? {
            // The plan is the provider; the model keeps its own name, because
            // there are several to choose from and "Eggent AI" no longer says
            // which one is answering.
            provider: modelLock.label,
            id: configuredModel.id,
            name: configuredModel.name,
          }
        : {
            provider: configuredModel.provider,
            id: configuredModel.id,
            name: configuredModel.name,
          }
      : undefined,
    context: configuredModel?.contextWindow
      ? {
          tokens: null,
          contextWindow: configuredModel.contextWindow,
          percent: null,
        }
      : undefined,
  };
}

export async function getPiModelsState() {
  // Somebody opening the model list may have just done whatever opens a model,
  // so a list older than a minute is fetched again first.
  await refreshManagedCatalogIfStale();
  const modelRuntime = await getPiModelRuntime();
  const modelRegistry = await getPiModelRegistry(modelRuntime);
  await modelRegistry.refresh();

  const [available, storedCredentials, settings] = await Promise.all([
    Promise.resolve(modelRegistry.getAvailable()),
    modelRuntime.listCredentials() as Promise<readonly StoredCredentialInfo[]>,
    getPiSettingsState(),
  ]);
  const storedAuth = Object.fromEntries(storedCredentials.map((credential) => [credential.providerId, credential]));
  const all = modelRegistry.getAll();
  const providers = modelRuntime.getProviders();
  const providerIds = Array.from(new Set(all.map((model) => model.provider))).sort();
  const oauthProviders = providers
    .filter((provider) => Boolean(provider.auth?.oauth))
    .map((provider) => ({
      id: provider.id,
      name: provider.auth?.oauth?.name || provider.name || provider.id,
      usesCallbackServer: Boolean(provider.auth?.oauth && "callback" in provider.auth.oauth),
    }));
  const subscriptionOnlyProviderIds = new Set(["openai-codex", "github-copilot"]);
  const serializeModel = (model: (typeof all)[number], isAvailable: boolean) => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    available: isAvailable,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: Boolean(model.reasoning),
    input: model.input,
  });
  const isAvailable = (provider: string, modelId: string) =>
    available.some((item) => item.provider === provider && item.id === modelId);
  const currentModel = settings.defaultProvider && settings.defaultModel
    ? all.find((model) => model.provider === settings.defaultProvider && model.id === settings.defaultModel)
    : undefined;
  const modelLock = await getEggentAiModelLockState();
  const imageGeneration = await getImageGenerationState();
  const services = await getServicesState((provider) => modelRegistry.getProviderDisplayName(provider), imageGeneration);

  if (modelLock.locked) {
    // Being on the included plan is a provider, not a model. The screen used to
    // synthesize one fake entry named after the plan, which is why a workspace
    // on Eggent AI had nothing to choose between; it now reports the models the
    // deployment actually offers, under the provider's label.
    const managedProvider = (await getManagedProviderId()) || "eggent-ai";
    const catalog = await readManagedCatalog();
    const offered = available
      .filter((model) => model.provider === managedProvider)
      .map((model) => ({ ...serializeModel(model, true), provider: "eggent-ai" }));
    // A workspace that has never reached the gateway has no catalog and one
    // model in models.json. It keeps working, on one entry named after the plan.
    const lockedModels = offered.length > 0
      ? offered
      : [{
          provider: "eggent-ai",
          id: modelLock.label,
          name: modelLock.label,
          available: true,
          contextWindow: MANAGED_MODEL_CONTEXT_WINDOW,
          maxTokens: MANAGED_MODEL_MAX_TOKENS,
          reasoning: false,
          input: ["text", "image"] as string[],
        }];
    // The same order the run resolves in, so the screen cannot report one model
    // while another answers: what is saved, else the catalog default, else the
    // first on offer.
    const lockedModel = pickManagedRuntimeModel({
      managedAvailable: lockedModels,
      managedProvider: "eggent-ai",
      workspaceChoice: { provider: "eggent-ai", model: settings.defaultModel },
      catalogDefaultId: managedDefaultTextModel(catalog)?.id,
    }) || lockedModels[0];
    return {
      agentDir: getPiAgentDir(),
      authFile: getPiAuthPath(),
      settings: {
        ...settings,
        defaultProvider: "eggent-ai",
        defaultModel: lockedModel.id,
      },
      modelsFile: getPiModelsPath(),
      modelLock,
      imageGeneration,
      services,
      current: {
        provider: "eggent-ai",
        providerName: modelLock.label,
        model: lockedModel,
        auth: { configured: true, source: "managed", label: modelLock.label },
        credentialType: "api_key",
        stored: false,
      },
      oauthProviders: [],
      apiKeyProviders: [],
      credentials: [],
      providers: [{
        id: "eggent-ai",
        name: modelLock.label,
        auth: { configured: true, source: "managed", label: modelLock.label },
        credentialType: "api_key",
        stored: false,
        modelCount: lockedModels.length,
        availableModelCount: lockedModels.length,
      }],
      models: lockedModels,
      availableModels: lockedModels,
      // What the catalog says about each one - the sentence under the name and
      // what it costs. Core holds no price table of its own; this is the
      // deployment's own answer, passed through.
      managedModels: catalog.filter((model) => model.kind === "text"),
      savedModel: { provider: "eggent-ai", providerName: modelLock.label, model: lockedModel.id, available: true },
      runtimeModel: { provider: "eggent-ai", providerName: modelLock.label, model: lockedModel },
    };
  }

  // The managed credential survives switching to your own provider, and can be
  // recovered from the environment even when auth.json lost it, so the UI can
  // always offer a way back instead of an empty API-key box.
  const managedProviderId = await getManagedProviderId();
  const managedRecoverable = await managedCredentialRecoverable();

  // What the workspace is set to, and what will actually answer. The two part
  // company when a saved model is not in the provider's list any more: the
  // runtime falls back without a word, and a screen reporting only the registry
  // then said "no model selected" over a workspace that had one.
  const savedProvider = settings.defaultProvider;
  const savedModelId = settings.defaultModel;
  const savedIsAvailable = Boolean(savedProvider && savedModelId && isAvailable(savedProvider, savedModelId));
  const runtimeModel = savedIsAvailable
    ? available.find((model) => model.provider === savedProvider && model.id === savedModelId)
    : await fallbackRuntimeModel(available);

  return {
    savedModel: savedProvider && savedModelId
      ? {
          provider: savedProvider,
          providerName: modelRegistry.getProviderDisplayName(savedProvider),
          model: savedModelId,
          available: savedIsAvailable,
        }
      : null,
    runtimeModel: runtimeModel
      ? {
          provider: runtimeModel.provider,
          providerName: modelRegistry.getProviderDisplayName(runtimeModel.provider),
          model: serializeModel(runtimeModel, true),
        }
      : null,
    agentDir: getPiAgentDir(),
    authFile: getPiAuthPath(),
    settings,
    modelsFile: getPiModelsPath(),
    modelLock,
    imageGeneration,
    // Who draws, transcribes and looks back, and what each could be pointed at.
    services,
    // Only providers this workspace holds a key for can serve images, so the
    // image picker offers exactly those and nothing else.
    imageProviders: services.imageProviders,
    managed: { available: managedRecoverable, providerId: managedProviderId || "eggent-ai", label: modelLock.label },
    // Also here, not only under the lock: a workspace on its own provider can
    // still put one project on the included model, and that form offers the
    // same list.
    managedModels: (await readManagedCatalog()).filter((model) => model.kind === "text"),
    current: currentModel ? {
      provider: settings.defaultProvider,
      providerName: modelRegistry.getProviderDisplayName(settings.defaultProvider || currentModel.provider),
      model: serializeModel(currentModel, isAvailable(currentModel.provider, currentModel.id)),
      auth: modelRegistry.getProviderAuthStatus(currentModel.provider),
      credentialType: storedAuth[currentModel.provider]?.type,
      stored: Boolean(storedAuth[currentModel.provider]),
    } : null,
    oauthProviders,
    apiKeyProviders: providerIds
      .filter((provider) => !subscriptionOnlyProviderIds.has(provider))
      .map((provider) => ({
        id: provider,
        name: modelRegistry.getProviderDisplayName(provider),
        auth: modelRegistry.getProviderAuthStatus(provider),
      })),
    credentials: Object.entries(storedAuth).map(([provider, credential]) => ({
      provider,
      providerName: modelRegistry.getProviderDisplayName(provider),
      type: credential.type,
      auth: modelRegistry.getProviderAuthStatus(provider),
    })).sort((a, b) => a.providerName.localeCompare(b.providerName)),
    providers: providerIds.map((provider) => ({
      id: provider,
      name: modelRegistry.getProviderDisplayName(provider),
      auth: modelRegistry.getProviderAuthStatus(provider),
      credentialType: storedAuth[provider]?.type,
      stored: Boolean(storedAuth[provider]),
      modelCount: all.filter((model) => model.provider === provider).length,
      availableModelCount: available.filter((model) => model.provider === provider).length,
    })),
    models: all.map((model) => serializeModel(model, isAvailable(model.provider, model.id))),
    availableModels: available.map((model) => serializeModel(model, true)),
  };
}
