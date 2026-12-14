## Run 55-super-admin-15e-web-console ("admin-web-console") - session fcc799b9, tdd-flow 0.45.0, 10.12 08:08 .. 13:33 (UTC)
Outcome: done; 17/17 tasku; PR https://github.com/marekduciuc/symple-crm/pull/178 (OPEN, v 15:30 UTC bezi CI na 314c42b2); 0 otazek behem implementace; ~5 h 25 min. Autopilot (main session 7fc62725) bezel s `--merge` (radek 1746) a PR hlidal pres `merge-pr`.

Kratka odpoved: testy nakonec opravene byly - fixer z autopilota je opravil v 15:11 (commit 1d713456). Hodinu a pul se ale nedelo nic, protoze `merge-pr` spadl na vypadku spojeni s GitHubem jeste predtim, nez CI dobehlo, a hned potom vypadlo spojeni i s Claude API. Session tak nemela jak zareagovat, dokud jsi v 15:08 nenapsal "pokracuj".

### Findings
1. **Backend testy padaly na PR kvuli poradi testu, ne kvuli kodu vetve** - repo
   - Co se stalo: Na PR #178 skoncil `backend-tests` v CI (run 48557569462, head 5549e7d1, 13:33-13:45) dvema chybami z 877: `AresCacheCleanupIT.cleanupDeletesExpiredCompanyRowsAndKeepsLegalFormListAc26` (mel `["27074358","33333333","#PravniForma"]`, cekal `["#PravniForma","33333333"]`) a `VatReliabilityCacheCleanupIT.cleanupDeletesOnlyExpiredVatRowsAndNoAresRowsAc6` (navic radek `CZ25596641`). Lokalne pred pushem prosel stejny prikaz `./mvnw -B verify` (bg session radek 1626: beh dlouhy 9:34 min skoncil 13:30 UTC; cache hit byl spravny, merge mainu v 13:31 prinesl jen soubory `.tdd-flow/features/35-f3*`, `35-f6*`). Vetev zadny z techto testu ani tabulek cache nemenila (z backend testu menila jen `admin/*`, `auth/*`, `AdminGateFilterTest`).
   - Proc: Oba ITy praznily `ares_cache` / `vat_reliability_cache` jen v `@AfterEach`. ITy sdili jednu DB a Failsafe je pousti v poradi souboru na disku. Na macOS (APFS) toto poradi vychazi jinak nez v CI (Linux), a kdyz v CI probehly VAT ITy driv (`VatRateLimitIT`, `VatItBase`), nechaly v tabulkach radky. Chyba je v repu od e399d34f (#130, 05.12). Stack.md tady nic nezanedbal: `test command (all)` je stejny jako v `.github/workflows/backend-tests.yml:42` (`./mvnw -B verify`). Lokalni beh to zachytit nemohl. Jestli poradi v CI zmenila prave tato vetev, jsem neoveril.
   - Fix: hotovo v 1d713456 (uklid i v `@BeforeEach`, jako to dela `AresItBase`/`VatItBase`). Dalsi krok je volitelny: projit ostatni ITy, ktere asertuji nad celou tabulkou a uklizi jen po sobe, nebo ve Failsafe nastavit `runOrder=alphabetical`, aby bylo poradi lokalne i v CI stejne.

2. **`merge-pr` hlasi chybu spojeni s GitHubem jako `step: "checks"` bez `again`, stejne jako cervene CI** - plugin
   - Co se stalo: Autopilot pustil `merge-pr` v 13:33:35 (main radek 3198). V 13:39 skoncil s `{"merged":false,"step":"checks","reason":"error connecting to api.github.com ..."}` (radek 3446). CI v te dobe jeste bezelo a dobehlo az v 13:45. Na cervene CI se tedy `merge-pr` vubec nedostal.
   - Proc: `bin/tdd-flow` ~radek 4357: `if (w.error) return stop('checks', w.error);`. Jedno neuspesne volani `gh pr checks` (sitova chyba) cele cekani ukonci. Autopilot SKILL.md (sekce Merge, radky 168-173) bere `step: "checks"` jako cervene CI: posle fixer a pocita to jako jedinou opravu PR v behu. Kdyby session v 13:39 bezela, poslala by fixer na zatim zelene/bezici CI a opravu by spotrebovala zbytecne. V 15:08 to session rozpoznala sama (radek 3449 "nebylo to kvuli testum, ale kvuli docasne chybe spojeni") a CI overila rucne (radek 3450), ale to je jeji vlastni usudek, ne postup ze skillu.
   - Fix: Prechodne chyby `gh` (connect, ECONNREFUSED/ENOTFOUND, 5xx) v `pollChecks`/`merge-pr` zkouset dal do `callEnd`, nebo vracet `again: true` (pripadne vlastni `step: "network"`). V autopilot SKILL.md doplnit, ze takovy vysledek se jen pusti znovu a fixer se neposila.

3. **Hodinu a pul se na cervene CI nereagovalo: vypadek spojeni s Claude API** - one-off
   - Co se stalo: Notifikace o konci `merge-pr` prisla v 13:39 (radek 3344). Turn, ktery ji mel zpracovat, a vsechny dalsi skoncily chybou API: 13:42 `ECONNREFUSED` (3358), 13:46 `ENOTFOUND` (3383), 14:21 a 14:24 `ECONNREFUSED` (3408, 3431). Tvoje "kde jsme?" (14:18) a "pokracuj" (14:21) proto zustaly bez odpovedi. Zabralo az "pokracuj" v 15:08:02 (radek 3433). Pak to slo rychle: 15:08:12 kontrola CI, 15:08:45 fixer (radek 3477), 15:11 commit 1d713456, push, 15:26 `merge-pr` (radek 3628). Ten nejdriv sloucil novy `main` (#179) a pushnul 314c42b2, takze CI bezi znovu, a v 15:26:57 je `merge-pr` znovu spusteny na pozadi (radek 3653).
   - Proc: Sit/API na stroji, kde bezel autopilot. Background session fcc799b9 byla v te dobe uz `done` (run-report 13:33:18, bg radek 1668) a podle navrhu PR nehlida. Hlida ho jen autopilot.
   - Fix: none. Jestli se to bude opakovat, stal by za uvahu automaticky retry turnu po chybe API, ale to je vec Claude Code, ne pluginu.

4. **Druhy `merge-pr` po oprave fixeru bezel bez `rerunFailed: true`** - plugin (drobnost)
   - Co se stalo: Radek 3628 `{"slug": "55-super-admin-15e-web-console"}`, ackoli SKILL.md krok 4 (radek 172) chce `{"slug", "rerunFailed": true}`.
   - Proc: Session se od textu odchylila. Tady to nevadilo, protoze push fixeru stejne spustil nove CI. Pri flaky selhani bez noveho pushe by ale vypadl jeden opakovany beh.
   - Fix: zadny, nebo v kroku 4 zduraznit, ze `rerunFailed` patri i k behu po pushi fixeru.

### Worked as designed
- Bg session: oba fixery behem implementace zabraly (T-1b neodskrtnuty, radek 235 -> renumbering 98d73e9a; T-15 red suite, radek 785 -> 16a83b7f), simplify + code-review + jedno kolo oprav (6c1b2633), `sync-base` (radek 1604), e2e pred pushem (radek 1621) a push-gate s cache (radek 1626) probehly spravne. `run-report done` odpovida skutecnosti (PR otevreny, 17/17 tasku).
- Autopilot `--merge`: po `done` hned pustil `merge-pr` (radek 3198), po zjisteni cerveneho CI poslal `tdd-flow:fixer` s `model: fable, effort: high` (radek 3477), opravu pushnul a merge zopakoval. `merge-pr` pred merge sloucil novy main a vratil `again` (radek 3650).

### Not checked
- Vysledek aktualniho CI na 314c42b2 a jestli `merge-pr` z radku 3653 PR #178 zmerguje. V 15:30 UTC jeste bezely `backend-tests` a `web-tests`.
- Jestli poradi ITu v CI zmenila prave tato vetev (pridane `admin/*IT`), nebo jestli by to stejne selhalo i na mainu. Main CI od 05.12 tyto dva testy nikdy neshodil.
- Transcript fixeru (a35066c7fede2c472) jsem neotviral. Pricinu beru z jeho commit message 1d713456 a ta sedi s logem CI.

Ktere z nalezu chces opravit ted? (2 a 4 jsou zmeny pluginu, ty pujdou pres PR v marek-plugins; 1 je uz opraveny ve vetvi PR #178.)
