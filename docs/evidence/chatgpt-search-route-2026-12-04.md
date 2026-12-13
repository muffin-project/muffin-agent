# ChatGPT web search route and pause (#1030)

On dev `cf2118a3`, the hosted-search adapter accepts only a top-level ChatGPT main provider and uses `models.main`. The search call runs outside the inference failover wrapper. Its separate route therefore ignores a recorded pause. [ADR-0110](../decisions/0110-catena-di-provider-in-ordine.md) already provides the ordered provider/model pairs and the live, persisted pause for each link.

## Documented peer behavior

- Hermes gives an explicit search backend priority over its shared selection and credential auto-detection. Its native OpenAI path is tied to the Codex Responses transport and login. Hermes also documents a configurable keyless rescue for some managed routes. Its inference fallback documentation describes skipping a rate-limited primary until the known reset and distinguishing static from live readiness. [Hermes web search](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search) · [Hermes inference fallback](https://hermes-agent.nousresearch.com/docs/user-guide/features/fallback-providers)
- OpenClaw's explicitly selected managed search provider has no automatic fallback. Codex Hosted Search can be selected as a separate bounded worker. Managed search failures name the provider and give a diagnostic without including upstream bodies. Inference auth cooldown and model fallback have separate rules. [OpenClaw web search](https://docs.openclaw.ai/tools/web) · [OpenClaw model failover](https://docs.openclaw.ai/concepts/model-failover)

## Muffin's choice

For explicitly selected ChatGPT search, use the **first ChatGPT link in the configured main chain**, including that link's model. Read its existing pause before preparing the hosted request and recheck before sending. A known pause makes search unavailable and supplies the reason, next eligible time and remedy. When there is no pause, local configuration alone cannot establish reachability. The query still goes through the existing capability check and to the selected ChatGPT backend.

Selecting the last successful inference route would make search depend on unrelated inference traffic. Using automatic search-provider rescue could send the query to a different recipient. The chosen routing rule preserves the explicit backend and uses the pause already defined in ADR-0110. This slice needs no new authority or persistence rule.

## Reproduction

Run `npm run build` followed by `npm run test:acceptance -- evals/acceptance/scenarios/chatgpt-search-route.accept.ts`. The fixture uses the compiled CLI, gateway, loopback Telegram and inference provider, synthetic hosted-search responses, and a temporary Home. It compares the search model and query on the wire, the known-pause network attempts, and the local diagnostics. On the dev control, copy only the fixture into a separate checkout before running it.
