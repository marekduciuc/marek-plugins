## Run symple-crm-f8 - session 7fc62725, tdd-flow 0.44.1, 09.12.2026 13:05 .. 14:11 (session stále běží)

Outcome: interaktivní session (board, resolve-questions pro 78, 35-f5, 55, 67 a 4 recheck běhy analyze-requirements). Recheck 78 (wf_26338dba-a1e) prošel; recheck 55 dvakrát spadl (wf_84e06138-531, wf_b961b7f7-a62) na chybě pluginu; recheck 67 (wf_2866204f-294) v době analýzy běží a míří ke stejné chybě. Spec 35-f5 a 78 approved, 55 a 67 draft. PR žádný. Verze pluginu podle "Base directory for this skill" (ř. 66, 136, 426): 0.44.1; cache 0.44.1 a repo (větev tdd-flow/feature/attach-by-id) mají `workflows/analyze-requirements.js` i `bin/tdd-flow` shodné.

### Findings

1. **Recheck padá, protože výstup `tdd-flow context` (~150 KB) nejde přes LLM relay přenést celý** - plugin
   - Co se stalo:
     - ř. 822 (13:47): wf_84e06138-531 failed: `cannot recheck 55-super-admin-15e-web-console: the output of tdd-flow context was not relayed completely: array sizes differ (CLI: otherSpecs=48 decisions=92 note); relayed: -)`.
     - ř. 1008 (13:53): wf_b961b7f7-a62 failed se stejnou chybou (chybí `otherSpecs=48`, všech 48x `acs`/`outOfScope`, `decisions=94`).
     - Výstup CLI má 153 340 B (`tool-results/bioet0a2i.txt`); Bash ho kvůli velikosti uložil do souboru, script-runner ho musel číst po kouscích (cat, python, `head -c ... | tail -c` po 24-28 KB) a pak přepsat do StructuredOutput.
     - Relay agent (haiku) v wf_84e06138-531, agent-a2bb986dc73642086.jsonl ř. 53-60: vrátil `"shape":"otherSpecs=48 (per-item acs and outOfScope counts; full array not transcribed here)..."` a pole vynechal. Retry na worker modelu (agent-a2d37f35ac599a94d.jsonl ř. 41): `"shape":"otherSpecs=48 decisions=92 (large arrays omitted from this reply, see note)"`. Totéž v druhém běhu (agent-ad691a9a4be574f7d.jsonl ř. 75-94: nejdřív nevalidní `__unparsedToolInput`, pak zkrácený výsledek; retry agent-ab70767b21e402186.jsonl ř. 71).
     - Recheck 78 (wf_26338dba-a1e, agent-a8e9ced2dd8401eec.jsonl ř. 107) prošel jen náhodou: agent přepsal 145 KB JSON do StructuredOutput, trvalo to 3 minuty (13:24:39 -> 13:27:42).
     - Recheck 67 (wf_2866204f-294, agent-a0a032cc0542c11fb.jsonl) dělá totéž: kouskuje 48 speců a 99 rozhodnutí. Hlavní session to sama čeká (ř. 1117: "Může ale narazit na stejnou chybu pluginu jako u 55").
   - Proč:
     - `bin/tdd-flow:1402-1420` (`context`) vrací vždy plný digest všech ostatních speců (`specDigest`, ř. 1668-1673: slug, title, status, path, všechny AC názvy, Out of scope) a všechna rozhodnutí (`collectDecisions`). Velikost roste s počtem speců: 48 speců + 92-99 rozhodnutí = ~150 KB.
     - `workflows/analyze-requirements.js:127-145` (`cli()`) posílá výstup přes script-runner, který má celý JSON přepsat "every field and array item exactly as printed" (ř. 132). Kontrola `relayProblem` (ř. 108-116) neúplnost správně odhalí, retry přes `tdd-flow replay` (ř. 140) ale jen zopakuje stejný 150KB výstup, takže skončí stejně.
     - `workflows/analyze-requirements.js:209`: v módu recheck vede jakékoli selhání contextu k `throw`, i když chybí jen otherSpecs/decisions (vstup pro cross-spec critic), ne spec. Nový běh (ne recheck) má aspoň fallback na agenty (ř. 210).
     - Plugin na to dřív nenarazil, protože počet speců a rozhodnutí v repu symple-crm postupně dorostl nad hranici, kterou relay zvládne.
   - Oprava (dvě části, druhá je pojistka):
     1. **Nepřenášet digest jedním relayem.** V `bin/tdd-flow` přidat stránkování: `context` vrací jádro (stack, kind, state, req, spec) plus `counts: {otherSpecs, decisions}`. Nový příkaz, např. `context-digest {feature|slug, part: "otherSpecs"|"decisions", offset, limit}`, vrací jednu stránku (limit nastavit tak, aby stránka měla méně než ~20 KB a Bash ji neukládal do souboru, třeba 12 speců nebo 25 rozhodnutí). Ve workflow za ř. 207:
        ```js
        async function digest(part, total, feature) {
          const out = []
          for (let off = 0; off < total; off += PAGE[part]) {
            const r = await cli('context-digest', { feature, part, offset: off, limit: PAGE[part] }, PART_SCHEMA[part], { label: `context ${part} ${off}`, phase: 'Context' })
            if (!r.ok) return null           // chyba jen digestu, ne contextu
            out.push(...r.result.items)
          }
          return out
        }
        ```
        Každá stránka má vlastní `shape` a `replay`, takže kontrola úplnosti zůstane. Zároveň zmenšit `specDigest`: AC názvy nejsou nutné (cross-spec critic si podle komentáře na ř. 77 stejně otevírá podezřelé spece přes `path`), nebo je zkrátit na `id` a prvních ~60 znaků názvu.
     2. **Selhání digestu nemá shodit recheck.** `analyze-requirements.js:209` změnit tak, aby `throw` nastal jen bez `known.spec`. Když selže jen digest, pokračovat s `otherSpecs = []`, `decisions = []`, přeskočit cross-spec critic a `log('context: other specs/decisions not relayed - cross-spec critic skipped')`, a uvést to ve výsledku běhu, aby to uživatel viděl.
     3. Stejný `cli()` je zkopírovaný v `tdd-implement.js`, `simplify.js`, `deploy.js`, `document.js` (test v `tests/cli.test.cjs` hlídá shodu kopií), takže změnu `cli()` je potřeba udělat ve všech. Stránkování stačí pro `context` v analyze-requirements. Do `tests/cli.test.cjs` přidat test `context-digest` (offset/limit, poslední stránka).

2. **Kontrola úplnosti bere `shape` z přepisu agenta, ne z CLI** - plugin (riziko, v tomto běhu neškodilo)
   - Co se stalo: `relayProblem` (`analyze-requirements.js:112`) čte `r.shape`, které vrátil relay agent. V tomto běhu agent shape přepsal na prózu (`"otherSpecs=48 (per-item acs ... not transcribed here)"`, agent-a2bb986dc73642086.jsonl ř. 53). Chyba se stejně ukázala, protože ve shape zůstalo `otherSpecs=48` a ve výsledku pole chybělo.
   - Proč: agent, který zkrátí pole i shape stejně (např. `otherSpecs=10` a 10 položek), kontrolou projde. Shape tedy neověřuje to, co CLI opravdu vytisklo.
   - Oprava: CLI ukládá v `saveRelay` výstup pod `_relay` id. `replay` (nebo malý příkaz `tdd-flow relay-shape {id}`) by mohl vrátit jen původní `shape` (krátký řetězec, ten agent přepíše bez rizika) a `relayProblem` by porovnával proti němu. Případně CLI vytiskne na začátek výstupu `shape` a délku a workflow porovná i `JSON.stringify(result).length` s tolerancí.

3. **Hlavní session správně nepoužila "recovery" návrh harnessu** - one-off / fungovalo
   - Co se stalo: po prvním selhání session (ř. 826) recheck 55 zopakovala beze změny (ř. 902) a stejný výsledek byl předvídatelný (stejné args = stejné relay id `context-1fpxbbo-1`, stejná velikost). Po druhém selhání to správně nahlásila jako chybu pluginu (ř. 1126) a zeptala se, jestli 55 schválit bez kontroly.
   - Proč: chybová hláška nerozlišuje "relay příliš velkého výstupu" od přechodné chyby, takže opakování vypadalo rozumně.
   - Oprava: součást findingu 1; po opravě 1.2 hláška zmizí. Případně do chyby z `cli()` doplnit velikost výstupu (`saved output N KB`), aby bylo vidět, že opakování nepomůže.

### Fungovalo podle návrhu
- `relayProblem` neúplný relay odhalil a workflow nepokračoval s ořezanými daty (žádný cross-spec critic nad částečným seznamem).
- Retry přes `tdd-flow replay` (CLI se nespustilo dvakrát, stejné relay id).
- Recheck 78 doběhl celý (critics, revise, settle, settle-questions) a vrátil smysluplné změny a nové otázky Q-19, Q-20 (ř. 803-871).
- resolve-questions: otázky se kladly po jedné s číslem a zároveň v dialogu (ř. 165-346, 448-510, 575-732, 983-1102).
- board správně ohlásil, že nejsou worktree ani autopilot run (ř. 80, exit 1 s JSON chybou, ne pád).

### Neověřeno
- Výsledek recheck 67 (wf_2866204f-294): v době analýzy běžel, poslední zápis 14:11:57. Podle průběhu (přepis 48 speců a 99 rozhodnutí) skončí buď stejnou chybou, nebo projde po několika minutách jako 78.
- Přesná hranice velikosti, nad kterou relay selhává: 145 KB jednou prošlo (78), 150-153 KB dvakrát neprošlo (55). Jde spíš o ochotu modelu přepisovat velký výstup než o pevný limit, proto oprava nemá spoléhat na hranici, ale na stránkování.
- Stav repa symple-crm (spec soubory, approve a merge PR se spec) jsem nekontroloval, nebyl předmětem otázky.
