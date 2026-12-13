# Tax App- en Azure-integraties

## Configuratie en privacy

De integraties lezen uitsluitend het `.env`-bestand in de projectmap via Node `parseEnv`, onafhankelijk van de actieve werkmap; overgeërfde providerinstellingen worden niet samengevoegd. Zo kunnen modelproxy-instellingen van een ontwikkelomgeving geen Tax App-inhoud ontvangen. Bewaar sleutels alleen server-side, commit het bestand niet en herstart de server na wijzigingen.

Cosmos wordt alleen gelezen: queries, containermetadata en puntlezingen. Er zijn geen create-, upsert-, patch- of delete-aanroepen. Lokale overlegsessies staan los van de Tax App-bron. Bron-URL's worden niet automatisch opgehaald; dit voorkomt willekeurige server-side URL-verzoeken. Alleen de expliciet geconfigureerde Cosmos-, Azure OpenAI- en optionele Azure Search-diensten worden benaderd.

## Onderwerpen en bronvelden

De bibliotheek gebruikt `AppDB/taxapp`, documenttype `queue_item`, partitiesleutel `/id`. Zoeken en categorieën worden in geparametriseerde Cosmos-query's toegepast. Sortering is aflopend op de Cosmos-wijzigingstijd `_ts`, niet op publicatiedatum.

| API-veld | Tax App-bron |
| --- | --- |
| id | `queue:` plus base64url van het originele id |
| title / summary | `title` / `one_line_summary` |
| category | Nederlandse labelmapping van `domain`; onbekende labels blijven behouden |
| date | Eerste geldige kalenderdag uit `publication_date`, anders `date_captured` of `created_at`; weergegeven als ISO-datum op UTC-middernacht |
| sourceUrl / sourceLabel | Geldige HTTP(S)-`url_or_path` / `source_name` |
| questions | `vto_talking_points` en `follow_up_questions`; bestaande `questions` indien aanwezig |
| followUps | Daadwerkelijke `recommended_action`; geen verzonnen acties |
| context | Analyse, betekenis, relevantie, cliëntimpact, onzekerheden en gelabelde bespreek- en opvolgvragen |

Als de bron nog geen vragen bevat, zijn drie herkenbare algemene verificatievragen beschikbaar. Deze vragen zijn gesprekshulp, geen uitspraken uit de bron. Analyzedocumenten bevatten meer velden dan nog niet beoordeelde scrape-items. Ontbrekende inhoud blijft ontbrekend.

Voorbeelden van categorieën: `Vpb` → Vennootschapsbelasting, `VAT` → Btw, `IB-Lh` → Inkomsten- en loonbelasting, `Customs` → Douane. Ontbrekende categorieën worden `Overig`. De volledige unieke categorielijst wordt vijf minuten in geheugen bewaard.

Cosmos SDK 4 gebruikt `enableQueryControl: true` voor hervatbare cross-partition-sortering. Maximaal vier lege tussenpagina's worden per API-aanroep overgeslagen. Cursors zijn aan zoekterm en categorie gebonden en vervallen bij een serverherstart. Onderliggende bronwijzigingen maken paginering geen historische momentopname.

## Dag- en weekselectie

`listTopics({from, to})` en `GET /api/topics?from=2026-09-10&to=2026-09-10` filteren in Cosmos zelf. Beide grenzen zijn inclusief en moeten samen aanwezig zijn als geldige `YYYY-MM-DD`-datums, met `from <= to`. Ontbreekt één grens, is de kalenderdatum ongeldig of ligt het begin na het einde, dan volgt een veilige 400-fout. Zonder beide grenzen blijft de volledige bibliotheek beschikbaar. Een week wordt door de interface als maandag tot en met zondag aangeleverd.

De filter gebruikt de kalenderdag zoals vastgelegd in de bron, dus niet een verschoven lokale of UTC-dag van een timestamp. date-only waarden worden ook ondersteund. De eerste geldige dag uit `publication_date`, `date_captured` en `created_at` bepaalt zowel de filter als `Topic.date`. Ongedateerde items vallen buiten een gekozen bereik. `Topic.date` bevat die dag op UTC-middernacht, zodat de datumwaarde niet afhankelijk is van de oorspronkelijke timestamp-offset.

Datumgrenzen zijn queryparameters en onderdeel van de ondertekende cursor. Een cursor voor een andere dag, week of onbegrensde selectie wordt geweigerd. Dit is een gecontroleerde pagina, geen uitspraak over het totale aantal onderwerpen op die dag.

## Bewijs en beperkingen

Het geselecteerde onderwerp blijft altijd als bron beschikbaar, ook als verrijking faalt. De excerpt vermeldt expliciet dat het een Tax App-bronsamenvatting betreft en dat de primaire brontekst niet is opgehaald. Technische analyses en Charles-signalen zijn afgeleide inhoud, geen onafhankelijk bevestigende primaire bronnen.

Optionele verrijking:

- `Articles`, partitiesleutel `/source_domain`: maximaal één metadatarecord met dezelfde bron-URL. Screeningvelden zoals `llm_reason` worden niet als inhoudelijke bronuitleg gebruikt.
- `CharlesWeeklySignals`, partitiesleutel `/id`: maximaal twee relevante elementen uit `inventory[]`, gekoppeld via `evidence_development_ids`. Deze krijgen het label AI-signaal en geen verzonnen URL.
- Azure Search: maximaal drie resultaten met een titel, excerpt en geldige HTTP(S)-bron. Een geweigerde sleutel schakelt zoekverrijking voor de rest van het serverproces uit.

Bronnen hebben stabiele ids. Het backend resolveert modelcitaten uitsluitend tegen die ids en vertrouwt geen URL's uit modelantwoorden. De discussie moet conclusies en onzekerheden scheiden; menselijke broncontrole blijft nodig. Eenvoudige juridische verwijzingen die wel bestaan blijven in de context als te verifiëren verwijzing.

## Azure OpenAI

Benodigde velden: `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_API_VERSION` en `FAST_MODEL` of `BASE_MODEL`. De integratie kiest expliciet `FAST_MODEL` als dit is ingesteld, anders `BASE_MODEL`. De health-API vermeldt het werkelijk gekozen model.



Gedateerde Azure API-versies gebruiken de deployment-route. `v1` gebruikt `/openai/v1/chat/completions` met een modelveld. Beide routevormen zijn unit-getest; Antwoorden moeten JSON-objecten zijn. Afgebroken of ongeldige antwoorden geven een veilige foutmelding. Generatie heeft een timeout van 90 seconden en respecteert annulering. Elke gespreksronde veroorzaakt echte modelaanroepen en providerkosten.

## Stemmen

Met `VTO_LOCAL_VOICE=true` en een beschikbare lokale steminstallatie gebruikt de integratie de lokale `server/local-voice.mjs`-adapter. Health rapporteert dan `provider: local` en `configured: true`. De lokale adapter levert WAV; er wordt voor spraak geen tekst naar een clouddienst verzonden. Een mislukte lokale synthese leidt niet tot een stille Azure-aanroep.

De Windows-adapter verwacht `.local/voice-venv/Scripts/python.exe`, `.local/voices/nl_NL-mls-medium.onnx`, het bijbehorende `.onnx.json`-bestand en `server/tts_worker.py`. Runtime en stemmodel moeten apart aanwezig zijn; een configuratievlag alleen installeert ze niet. De integratietests vervangen de lokale adapter door mocks en bewijzen providerselectie en foutgedrag, niet de hoorbare kwaliteit of werking van een specifieke lokale installatie.

Zonder beschikbare lokale steminstallatie kiest de integratie alleen Azure-spraak als `AZURE_OPENAI_TTS_DEPLOYMENT` expliciet is geconfigureerd; anders rapporteert health browserstemmen. Nederlandse browserstemmen en hun kwaliteit hangen van browser en besturingssysteem af. Alle stemmen zijn synthetisch, geen opnamen van Company-medewerkers. De lokale configuratiecontrole is geen garantie dat elke latere synthese lukt.

Een modelcatalogus bewijst niet dat een spraakdeployment bestaat. Er wordt geen externe TTS-dienst gebruikt.

Na het beschikbaar maken van een echte Azure OpenAI-spraakdeployment kan de beheerder `AZURE_OPENAI_TTS_DEPLOYMENT` in het lokale configuratiebestand instellen en de server herstarten. De spraakadapter vraagt MP3 op voor bestaande gesprekstekst. De huidige configuratie bevat geen afzonderlijke Azure Speech-sleutel of -regio; Azure Speech is geen geïmplementeerde alternatieve provider.

## Cinema, timing en gedeelde synthese

De lokale worker houdt Piper en de ONNX-sessie geladen (standaard twee threads). De HTTP-laag dedupliceert identieke aanvragen en begrenst cache en wachtrij; de browser bereidt maximaal twee volgende bijdragen voor. Numerieke `X-VTO-Timing`-segmenten koppelen echte audioduur aan UTF-16-tekstposities. `X-VTO-Cache` en `Server-Timing` maken cachetreffers en verwerkingstijd controleerbaar zonder broninhoud te loggen.

Nieuwe AI-bijdragen kunnen unieke exacte citaten aan diagramonderdelen koppelen. De server valideert citaten en verwijzingen voordat tekstposities worden opgeslagen. Onjuiste of dubbelzinnige cues worden weggelaten. Oudere records blijven leesbaar en gebruiken een lexicale captionfallback, zonder achteraf LLM-uitvoer te verzinnen.

`GET /api/agendas?summary=1` en `GET /api/sessions?summary=1` geven alleen metadata voor de geschiedenis. De routes zonder deze optie behouden hun volledige antwoorden. Er is geen extra spraakserver of extern TTS-netwerkverzoek voor de lokale provider.

