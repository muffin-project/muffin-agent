import { SHIPPED_CATALOG } from '../core/capabilities/catalog.js';
import { assessCapabilities, renderFindingsPlain } from '../core/capabilities/doctor.js';
import {
  disableCapability,
  enableCapability,
  type InstallerDeps,
  installCapability,
  removeCapability,
  verifyInstalledFiles,
} from '../core/capabilities/installer.js';
import {
  consentFor,
  installBlock,
  type Manifest,
  proposalFor,
} from '../core/capabilities/manifest.js';
import { readState } from '../core/capabilities/store.js';

/**
 * `muffin capability` — the owner surface for capability plugins (#1323).
 *
 * Plain words first: `list` and `status` say how things are, `install`
 * shows the exact proposal and does nothing until `--yes` (the CLI form of
 * the tappable chat action; the consent is bound to the proposal hash
 * either way). No subcommand here downloads silently, and none asks the
 * owner to run a technical remedy by hand.
 */

export const CAPABILITY_USAGE = `uso:
  muffin capability list              cosa c'è e com'è messo, in parole semplici
  muffin capability status            pronto / posso sistemarlo io / serve te
  muffin capability install <id>      mostra la proposta, non scarica niente
  muffin capability install <id> --yes   installa, dopo il tuo sì
  muffin capability enable <id>       accende una capacità installata
  muffin capability disable <id>      la spegne (resta installata)
  muffin capability remove <id>       la rimuove del tutto`;

export type CapabilityDeps = InstallerDeps & {
  out: (line: string) => void;
  catalog?: readonly Manifest[];
};

export async function cmdCapability(
  home: string,
  argv: string[],
  deps: CapabilityDeps,
): Promise<number> {
  const catalog = deps.catalog ?? SHIPPED_CATALOG;
  const [sub, id, ...rest] = argv;
  const read = readState(home);
  if (!read.ok) {
    deps.out(
      'Il registro delle capacità è illeggibile: non tocco niente finché non lo guardiamo insieme.',
    );
    return 1;
  }
  const state = read.state;

  // One assessment for list and status: the same findings doctor renders,
  // so `list` can never call a plugin ready while `status` puts it under
  // «Serve te» (blocked/invalid manifest, broken files, missing consent).
  const assess = () =>
    assessCapabilities({
      catalog,
      state,
      wantedIds: catalog.map((m) => m.id),
      brokenIds: Object.entries(state.plugins)
        .filter(([pluginId, installed]) => !verifyInstalledFiles(home, pluginId, installed).ok)
        .map(([pluginId]) => pluginId),
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    });

  switch (sub) {
    case 'list': {
      const findings = assess();
      for (const manifest of catalog) {
        const installed = state.plugins[manifest.id];
        const block = installBlock(manifest, deps.platform);
        const finding = findings.find((f) => f.id === `capability:${manifest.id}`);
        const how =
          installed !== undefined
            ? finding?.state === 'ready'
              ? `pronta (versione ${installed.version})`
              : finding?.state === 'needs-owner'
                ? `installata${installed.enabled ? ' e accesa' : ' ma spenta'} (versione ${installed.version}), ma non è pronta: serve te (dettagli con muffin capability status)`
                : `installata${installed.enabled ? ' e accesa' : ' ma spenta'} (versione ${installed.version}), ma non è pronta: posso sistemarla io (dettagli con muffin capability status)`
            : block?.code === 'blocked'
              ? 'non ancora installabile: serve una tua decisione'
              : block !== null
                ? 'non installabile ora su questo computer (dettagli con muffin capability status)'
                : 'non installata: posso installarla io, con il tuo sì';
        deps.out(`${manifest.title} — ${manifest.summary}`);
        deps.out(`  ${how}  [${manifest.id}]`);
      }
      // Installed but no longer in the catalog: still listed, needs-owner
      // exactly as status/doctor classify it — never hidden, never ready.
      // Disable/remove work from state alone; enable refuses.
      const catalogIds = new Set(catalog.map((m) => m.id));
      for (const id of Object.keys(state.plugins).sort()) {
        if (catalogIds.has(id)) continue;
        const installed = state.plugins[id];
        if (installed === undefined) continue;
        deps.out(`${id} — capacità installata che non conosco più`);
        deps.out(
          `  installata${installed.enabled ? ' e accesa' : ' ma spenta'} (versione ${installed.version}), ma non è pronta: serve te (dettagli con muffin capability status; puoi spegnerla o rimuoverla)  [${id}]`,
        );
      }
      return 0;
    }
    case 'status': {
      const findings = assess();
      deps.out(renderFindingsPlain(findings));
      return findings.some((f) => f.state === 'needs-owner') ? 1 : 0;
    }
    case 'install': {
      if (id === undefined) {
        deps.out(CAPABILITY_USAGE);
        return 2;
      }
      const manifest = catalog.find((m) => m.id === id);
      if (manifest === undefined) {
        deps.out(`Non conosco nessuna capacità chiamata «${id}».`);
        return 1;
      }
      const block = installBlock(manifest, deps.platform);
      if (block !== null) {
        deps.out(block.plain);
        return 1;
      }
      const installed = state.plugins[id];
      const proposal = proposalFor(manifest, {
        consentedAuthority: installed?.consentedAuthority ?? [],
        updating: installed !== undefined,
      });
      for (const line of proposal.plainLines) deps.out(line);
      if (!rest.includes('--yes')) {
        deps.out(`Per dirmi sì: muffin capability install ${id} --yes`);
        deps.out('Senza il tuo sì non scarico niente.');
        return 0;
      }
      const result = await installCapability(home, catalog, id, consentFor(proposal, 'cli'), deps);
      if (!result.ok) {
        deps.out(result.plain);
        return 1;
      }
      deps.out(
        result.action === 'already'
          ? `${manifest.title} è già pronta: non ho scaricato niente.`
          : `${manifest.title} è ${result.action === 'updated' ? 'aggiornata' : 'installata'} e pronta.`,
      );
      return 0;
    }
    case 'enable':
    case 'disable':
    case 'remove': {
      if (id === undefined) {
        deps.out(CAPABILITY_USAGE);
        return 2;
      }
      const manifest = catalog.find((m) => m.id === id);
      const result =
        sub === 'enable'
          ? enableCapability(home, catalog, id, deps)
          : sub === 'disable'
            ? disableCapability(home, catalog, id, deps)
            : removeCapability(home, catalog, id, deps);
      if (!result.ok) {
        deps.out(result.plain);
        return 1;
      }
      const title = manifest?.title ?? id;
      deps.out(
        sub === 'enable'
          ? `${title} è accesa.`
          : sub === 'disable'
            ? manifest === undefined
              ? `${title} è spenta. Resta installata, ma non è più nel catalogo: non posso riaccenderla, posso solo rimuoverla.`
              : `${title} è spenta. Resta installata, puoi riaccenderla quando vuoi.`
            : `${title} è rimossa.`,
      );
      return 0;
    }
    default:
      deps.out(CAPABILITY_USAGE);
      return sub === undefined ? 0 : 2;
  }
}
