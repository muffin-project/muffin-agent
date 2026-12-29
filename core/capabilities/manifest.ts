import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Capability plugins (#1323): a typed, pinned declaration of something Muffin
 * may install into its own home **only after the owner says yes to this exact
 * proposal**.
 *
 * The manifest is data, never instructions: no shell command, no install
 * script, no code the model can invent at runtime. Slice 1 installs plain
 * files only — archives (wheel/zip/tar) are a later slice with their own
 * extraction defences, which is exactly why the real Piper package is not in
 * the shipped catalog yet (see `catalog.ts`).
 *
 * Everything the owner is consenting to is in here and hashed into the
 * proposal: artifact URLs + sha256 + sizes, the only hosts that may be
 * contacted, disk budget, and the authority the capability needs once it
 * runs. If any of it changes, the proposal hash changes and an old consent
 * no longer matches.
 */

export const AUTHORITIES = [
  /** Runs a local binary shipped by the plugin. */
  'exec-local-binary',
  /** Reads content the owner produced (e.g. the text to speak). Never leaves home by itself. */
  'read-owner-private-content',
  /** Sends owner content to a network service at runtime. */
  'send-owner-content-outward',
  /** Writes outside the Muffin home. */
  'write-outside-home',
  /** Contacts the network at runtime, beyond the one-off download. */
  'network-runtime',
] as const;
export type Authority = (typeof AUTHORITIES)[number];

const AUTHORITY_PLAIN: Record<Authority, string> = {
  'exec-local-binary': 'far girare un programma sul tuo computer',
  'read-owner-private-content': 'leggere cose tue (restano in casa)',
  'send-owner-content-outward': 'mandare cose tue fuori, in rete',
  'write-outside-home': 'scrivere fuori dalla cartella di Muffin',
  'network-runtime': 'usare la rete mentre funziona',
};

export function authorityPlain(authority: Authority): string {
  return AUTHORITY_PLAIN[authority];
}

/**
 * A relative path inside the plugin's own directory. No absolute paths, no
 * `..`, no backslashes, no empty or dot segments: the installer joins this
 * under a directory it owns, and this shape is what makes that join safe
 * before any filesystem check runs.
 */
export const SafeRelativePath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      !p.includes('\0') &&
      p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    'path must be a safe relative path',
  );

const Hostname = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'exact hostname');

export const ArtifactSchema = z
  .object({
    /** Where the file lands inside the plugin directory. */
    path: SafeRelativePath,
    /** Pinned download URL. https only, no credentials/query/fragment; host must be declared. */
    url: z.string().url(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'lowercase hex sha256'),
    bytes: z.number().int().positive(),
    executable: z.boolean().optional(),
  })
  .strict();
export type Artifact = z.infer<typeof ArtifactSchema>;

export const SmokeSchema = z.discriminatedUnion('kind', [
  /** Every artifact present with the pinned hash. Proves integrity, not behaviour. */
  z.object({ kind: z.literal('files') }).strict(),
  /**
   * Run one installed artifact with fixed arguments, no shell, short
   * deadline, in the plugin directory. The arguments come from the shipped
   * manifest — never from the model, never from the owner at runtime.
   */
  z
    .object({
      kind: z.literal('run'),
      path: SafeRelativePath,
      args: z.array(z.string().max(64)).max(4),
    })
    .strict(),
]);
export type Smoke = z.infer<typeof SmokeSchema>;

export const ManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/, 'kebab-case id'),
    // Version becomes a directory name: safe characters only, no separators.
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/, 'safe version'),
    /** Owner-facing name, in plain words. */
    title: z.string().min(1).max(120),
    /** One plain sentence: what the owner gets. */
    summary: z.string().min(1).max(300),
    /**
     * `blocked` entries are declared so doctor can explain them honestly;
     * they carry no artifacts and the installer refuses them. A blocked
     * entry is a decision waiting on the owner, not a download waiting on a
     * flag.
     */
    status: z.enum(['installable', 'blocked']),
    blockedReason: z.string().min(1).max(500).optional(),
    platform: z
      .object({
        os: z.union([z.literal('any'), z.array(z.enum(['darwin', 'linux', 'win32'])).nonempty()]),
        arch: z.union([z.literal('any'), z.array(z.string().min(1)).nonempty()]),
      })
      .strict(),
    license: z
      .object({
        name: z.string().min(1).max(200),
        /**
         * Whether Muffin may fetch/redistribute this for the owner, or the
         * owner must decide first. `owner-decision` forces `blocked`.
         */
        redistribution: z.enum(['allowed', 'owner-decision', 'unknown']),
      })
      .strict(),
    artifacts: z.array(ArtifactSchema),
    permissions: z
      .object({
        /** The only hosts the download may contact, redirects included. */
        networkHosts: z.array(Hostname),
        /** Total disk the installed plugin may occupy. */
        diskBytes: z.number().int().nonnegative(),
        authority: z.array(z.enum(AUTHORITIES)),
      })
      .strict(),
    smoke: SmokeSchema,
  })
  .strict()
  .superRefine((m, ctx) => {
    const total = m.artifacts.reduce((sum, a) => sum + a.bytes, 0);
    if (m.status === 'installable') {
      if (m.artifacts.length === 0)
        ctx.addIssue({
          code: 'custom',
          path: ['artifacts'],
          message: 'installable needs artifacts',
        });
      if (m.license.redistribution !== 'allowed')
        ctx.addIssue({
          code: 'custom',
          path: ['license', 'redistribution'],
          message: 'installable requires redistribution: allowed',
        });
      if (m.permissions.diskBytes < total)
        ctx.addIssue({
          code: 'custom',
          path: ['permissions', 'diskBytes'],
          message: 'diskBytes must cover the artifacts',
        });
    }
    if (m.status === 'blocked' && m.blockedReason === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['blockedReason'],
        message: 'blocked needs a plain reason',
      });
    const seenPaths = new Set<string>();
    for (const [i, artifact] of m.artifacts.entries()) {
      if (seenPaths.has(artifact.path))
        ctx.addIssue({ code: 'custom', path: ['artifacts', i, 'path'], message: 'duplicate path' });
      seenPaths.add(artifact.path);
      let url: URL;
      try {
        url = new URL(artifact.url);
      } catch {
        continue; // zod url() already reported it
      }
      if (url.protocol !== 'https:')
        ctx.addIssue({ code: 'custom', path: ['artifacts', i, 'url'], message: 'https only' });
      if (url.username !== '' || url.password !== '')
        ctx.addIssue({
          code: 'custom',
          path: ['artifacts', i, 'url'],
          message: 'no credentials in URL',
        });
      // No query or fragment: a pinned artifact URL is a public address,
      // never a signed/token-carrying one — the proposal fingerprint
      // hashes this URL, and receipts/hosts stay content-free only if
      // nothing secret can ride in it. Raw-string check, so a trailing
      // bare `?`/`#` (empty search/hash after parsing) also refuses.
      if (artifact.url.includes('?') || artifact.url.includes('#'))
        ctx.addIssue({
          code: 'custom',
          path: ['artifacts', i, 'url'],
          message: 'no query or fragment in URL',
        });
      if (!m.permissions.networkHosts.includes(url.hostname))
        ctx.addIssue({
          code: 'custom',
          path: ['artifacts', i, 'url'],
          message: `host ${url.hostname} is not declared in permissions.networkHosts`,
        });
    }
    if (m.smoke.kind === 'run' && !seenPaths.has(m.smoke.path))
      ctx.addIssue({
        code: 'custom',
        path: ['smoke', 'path'],
        message: 'smoke must run an artifact of this manifest',
      });
    // Executing downloaded code is authority, whether it happens in the
    // install smoke or later at runtime: a manifest that ships an
    // executable artifact or a `run` smoke must declare
    // `exec-local-binary`, so the proposal can never tell the owner
    // "no special permission" while the installer runs what it fetched.
    if (
      (m.smoke.kind === 'run' || m.artifacts.some((a) => a.executable === true)) &&
      !m.permissions.authority.includes('exec-local-binary')
    )
      ctx.addIssue({
        code: 'custom',
        path: ['permissions', 'authority'],
        message: 'executable artifact or run smoke requires exec-local-binary authority',
      });
  });
export type Manifest = z.infer<typeof ManifestSchema>;

export type ParsedManifest = { ok: true; manifest: Manifest } | { ok: false; issues: string[] };

export function parseManifest(raw: unknown): ParsedManifest {
  const parsed = ManifestSchema.safeParse(raw);
  if (parsed.success) return { ok: true, manifest: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}

/** A catalog is a set of manifests with unique ids. Invalid entries are named, never silently dropped. */
export function parseCatalog(
  raw: unknown,
): { ok: true; catalog: Manifest[] } | { ok: false; issues: string[] } {
  if (!Array.isArray(raw)) return { ok: false, issues: ['catalog must be an array'] };
  const catalog: Manifest[] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of raw.entries()) {
    const parsed = parseManifest(entry);
    if (!parsed.ok) {
      issues.push(...parsed.issues.map((issue) => `catalog[${i}].${issue}`));
      continue;
    }
    if (seen.has(parsed.manifest.id)) issues.push(`duplicate plugin id: ${parsed.manifest.id}`);
    seen.add(parsed.manifest.id);
    catalog.push(parsed.manifest);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, catalog };
}

export function platformSupported(
  manifest: Manifest,
  platform: { os: string; arch: string } = { os: process.platform, arch: process.arch },
): boolean {
  const { os, arch } = manifest.platform;
  return (
    (os === 'any' || (os as string[]).includes(platform.os)) &&
    (arch === 'any' || arch.includes(platform.arch))
  );
}

/**
 * Authority the manifest's own shape implies, declared or not. Validation
 * refuses a manifest that omits it; the proposal and the installer still
 * derive it, so a hand-built manifest that bypassed parsing can neither
 * understate its permissions to the owner nor get its code executed.
 */
export function impliedAuthority(manifest: Manifest): Authority[] {
  return manifest.smoke.kind === 'run' || manifest.artifacts.some((a) => a.executable === true)
    ? ['exec-local-binary']
    : [];
}

/** Declared ∪ implied authority, in vocabulary order. This is what consent covers. */
export function effectiveAuthority(manifest: Manifest): Authority[] {
  const all = new Set<Authority>([
    ...manifest.permissions.authority,
    ...impliedAuthority(manifest),
  ]);
  return AUTHORITIES.filter((a) => all.has(a));
}

export type InstallBlockCode =
  | 'blocked'
  | 'platform-unsupported'
  | 'authority-undeclared'
  | 'manifest-invalid';
export type InstallBlock = { code: InstallBlockCode; plain: string; technical?: string };

/**
 * Why the installer would refuse this manifest right now, or `null` when it
 * would proceed (consent aside). One predicate shared by installer, doctor
 * and CLI, so no surface can call something ready — or propose enabling
 * it — while the installer would refuse the same manifest. That includes a
 * hand-built manifest that bypassed parsing and no longer validates
 * (undeclared host, http artifact, missing license decision, …): an
 * installed, enabled plugin whose declaration stopped being valid is
 * needs-owner, never ready.
 */
export function installBlock(
  manifest: Manifest,
  platform: { os: string; arch: string } = { os: process.platform, arch: process.arch },
): InstallBlock | null {
  const parsed = parseManifest(manifest);
  if (!parsed.ok) {
    // The one invalid shape with its own plain story and consent proposal:
    // downloaded code would run without the exec permission declared.
    const onlyUndeclaredExec = parsed.issues.every((issue) =>
      issue.startsWith(
        'permissions.authority: executable artifact or run smoke requires exec-local-binary',
      ),
    );
    if (onlyUndeclaredExec)
      return {
        code: 'authority-undeclared',
        plain: `${manifest.title} chiede di far girare un programma senza dichiararlo tra i permessi: non la installo finché la dichiarazione non torna.`,
      };
    return {
      code: 'manifest-invalid',
      plain: `${manifest.title} ha una dichiarazione che non torna: non la installo e non la tengo come pronta finché non la sistemiamo.`,
      technical: `invalid manifest ${manifest.id}: ${parsed.issues.join('; ')}`,
    };
  }
  if (manifest.status === 'blocked')
    return {
      code: 'blocked',
      plain: manifest.blockedReason ?? 'Questa capacità non è ancora installabile.',
    };
  if (!platformSupported(manifest, platform))
    return {
      code: 'platform-unsupported',
      plain: `${manifest.title} non è disponibile per questo computer (${platform.os}/${platform.arch}).`,
    };
  return null;
}

/** Stable stringify: object keys sorted at every depth, so the hash is about content, not key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/**
 * Fingerprint of the public proposal the owner consents to. The hashed
 * record is an explicit allowlist of the manifest's public declaration —
 * identity, artifacts (pinned URLs are credential-, query- and
 * fragment-free by schema, so no token can ride in one), hosts,
 * disk budget, declared permissions, license, smoke. No credential, token
 * or owner content ever enters a manifest, so this is a content
 * fingerprint for consent binding, not a credential digest: a fast hash
 * is the right tool, and any field added to the manifest later joins the
 * consent only by being named here on purpose.
 */
export function manifestFingerprint(manifest: Manifest): string {
  const publicProposal = {
    schemaVersion: manifest.schemaVersion,
    id: manifest.id,
    version: manifest.version,
    title: manifest.title,
    summary: manifest.summary,
    status: manifest.status,
    blockedReason: manifest.blockedReason,
    platform: manifest.platform,
    license: manifest.license,
    artifacts: manifest.artifacts.map((artifact) => ({
      path: artifact.path,
      url: artifact.url,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
      executable: artifact.executable,
    })),
    permissions: {
      networkHosts: manifest.permissions.networkHosts,
      diskBytes: manifest.permissions.diskBytes,
      authority: manifest.permissions.authority,
    },
    smoke: manifest.smoke,
  };
  return createHash('sha256').update(canonical(publicProposal)).digest('hex');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} byte`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * The exact thing the owner is asked to approve, in plain words, plus the
 * hash a consent must carry. The same proposal feeds the CLI prompt today
 * and a tappable chat action tomorrow: the surface changes, the contract
 * (label + proposalHash + explicit yes) does not.
 */
export type InstallProposal = {
  pluginId: string;
  version: string;
  proposalHash: string;
  totalBytes: number;
  hosts: string[];
  authority: Authority[];
  /** Authority the update would add over what the owner already consented to. */
  expandedAuthority: Authority[];
  /** Plain Italian lines for the owner. No hashes, no paths, no jargon. */
  plainLines: string[];
  action: CapabilityAction;
};

export type CapabilityActionKind =
  | 'install'
  | 'update'
  | 'enable'
  | 'disable'
  | 'remove'
  | 'owner-decision';

/**
 * A tappable action, surface-neutral. `id` is short enough for a Telegram
 * `callback_data` (64 bytes) and carries the proposal hash prefix so a stale
 * button cannot approve a changed proposal.
 */
export type CapabilityAction = {
  id: string;
  label: string;
  kind: CapabilityActionKind;
  pluginId: string;
  proposalHash?: string;
  requiresConsent: boolean;
};

export function actionFor(
  kind: CapabilityActionKind,
  manifest: Manifest,
  proposalHash?: string,
): CapabilityAction {
  const labels: Record<CapabilityActionKind, string> = {
    install: `Installa ${manifest.title}`,
    update: `Aggiorna ${manifest.title}`,
    enable: `Accendi ${manifest.title}`,
    disable: `Spegni ${manifest.title}`,
    remove: `Rimuovi ${manifest.title}`,
    'owner-decision': `Decidi tu: ${manifest.title}`,
  };
  return {
    id: `cap:${kind}:${manifest.id}${proposalHash === undefined ? '' : `:${proposalHash.slice(0, 12)}`}`,
    label: labels[kind],
    kind,
    pluginId: manifest.id,
    ...(proposalHash === undefined ? {} : { proposalHash }),
    requiresConsent: kind === 'install' || kind === 'update',
  };
}

export function proposalFor(
  manifest: Manifest,
  opts: { consentedAuthority?: readonly Authority[]; updating?: boolean } = {},
): InstallProposal {
  const proposalHash = manifestFingerprint(manifest);
  const totalBytes = manifest.artifacts.reduce((sum, a) => sum + a.bytes, 0);
  const consented = new Set(opts.consentedAuthority ?? []);
  // Effective, not merely declared: an executable artifact or a run smoke
  // means downloaded code will execute, and the owner must read that here
  // even if a hand-built manifest forgot to declare it.
  const authority = effectiveAuthority(manifest);
  const expandedAuthority = authority.filter((a) => !consented.has(a));
  const plainLines = [
    `${opts.updating ? 'Aggiorno' : 'Installo'}: ${manifest.title} — ${manifest.summary}`,
    `Scarico ${formatBytes(totalBytes)} da ${manifest.permissions.networkHosts.join(', ') || 'nessun sito'}, nella cartella di Muffin. Niente altro viene toccato.`,
    authority.length === 0
      ? 'Non gli serve nessun permesso speciale.'
      : `Per funzionare potrà: ${authority.map(authorityPlain).join('; ')}.`,
    ...(opts.updating && expandedAuthority.length > 0
      ? [
          `Attenzione: rispetto a ora potrà anche ${expandedAuthority.map(authorityPlain).join('; ')}. È un permesso nuovo, per questo te lo chiedo.`,
        ]
      : []),
    'Puoi spegnerlo o rimuoverlo quando vuoi.',
  ];
  return {
    pluginId: manifest.id,
    version: manifest.version,
    proposalHash,
    totalBytes,
    hosts: [...manifest.permissions.networkHosts],
    authority,
    expandedAuthority,
    plainLines,
    action: actionFor(opts.updating ? 'update' : 'install', manifest, proposalHash),
  };
}

/**
 * Explicit owner consent to one exact proposal. There is no ambient or
 * remembered consent for a download: a consent for proposal A never
 * authorizes proposal B, and an update that widens authority is a new
 * proposal by construction.
 */
export type Consent = {
  granted: true;
  proposalHash: string;
  source: 'cli' | 'chat' | 'test';
  at: string;
};

export function consentFor(
  proposal: InstallProposal,
  source: Consent['source'],
  at = new Date(),
): Consent {
  return { granted: true, proposalHash: proposal.proposalHash, source, at: at.toISOString() };
}
