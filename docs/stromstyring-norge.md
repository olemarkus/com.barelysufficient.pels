---
title: "Strømstyring for Homey Pro: kapasitetsledd og elbillading"
description: PELS styrer strømforbruket i Homey Pro etter kapasitetsledd og spotpris, og flytter elbillading, varmtvann og varme til de billigste timene helt automatisk.
---

# PELS for norske hjem

Utformingen av strømkostnadene og de ulike støtteordningene gjør PELS spesielt verdifull for norske hjem. Kapasitetsleddet i nettleien er praktisk talt umulig å håndtere uten automatisk styring — PELS er hjernen som styrer både etter kapasitetsledd og pris, time for time, slik at forbruket flyttes inn i de billigste timene helt av seg selv.

Enova har en støtteordning for pris- og effektstyrt energilagringssystem i boliger, og PELS er bygget for nettopp den rollen: appen styrer fleksibelt strømforbruk etter pris, effektgrense og prioritet i Homey. Se mer hos [Enovas side om pris- og effektstyrt energilagringssystem](https://enova.no/nb/privat/bolig/stotte/pris-og-effektstyrt-energilagringssystem/) for å bekrefte at din installasjon dekker Enovas kriterier.

## Hva PELS gjør

For å holde deg under et kapasitetstrinn trenger PELS en løpende måling av hele boligens effektforbruk. Som regel kommer dette fra en HAN-leser koblet til strømmåleren. Når dette er på plass, kan du sette opp hvilket kapasitetstrinn du ønsker å holde deg på, og deretter vil PELS sørge for at du holder deg under.

Når PELS ser at boligen nærmer seg grensen du har satt, reduseres de minst viktige enhetene først. Slik kan appen holde igjen fleksibelt forbruk uten at du må lage egne regler for hver situasjon.

Har du ikke HAN-leser, kan PELS likevel styre etter strømpris. Da legger PELS varme, varmtvann, elbillading og hjemmebatteri til de billigste timene, uten effektgrense. Du kan koble til en HAN-leser senere og slå på effektstyringen da.

PELS kan også styre etter strømpriser. PELS kombinerer spotpris, nettleie, avgifter, leverandørpåslag og valgt ordning for strømstøtte eller Norgespris i én timepris. Alt etter hva man ønsker, kan PELS øke temperatur i billige timer, senke temperatur i dyre timer, sørge for at varmtvann og elbillading kun skjer når strømmen er billig. Se [Kostnadsbesparende funksjoner](/cost-saving-functions) for de ulike mulighetene PELS tilbyr.

## Når PELS passer

PELS passer best når noe av det store strømforbruket i boligen kan vente litt eller kjøres med lavere effekt:

- elbillading
- varmtvannsbereder
- gulvvarme
- panelovn
- ventilasjon eller andre enheter med høy effekt

Appen er særlig nyttig når høyt samtidig forbruk kan gi et dyrere kapasitetstrinn. Den passer også når du vil bruke billigere timer uten å bygge mange egne Flows.

## Hva du trenger

Du trenger Homey Pro med PELS installert og én enhet Homey kan styre.

- **Prisstyring** trenger bare strømpriser. Den innebygde norske priskilden, Homey Energy eller Power by the Hour holder.
- **Effektstyring**, daglig budsjett og solcelleoverskudd trenger i tillegg en løpende måling av effekten for hele boligen. Målingen kan komme fra Homey Energy, en strømmåler i Homey (for eksempel en HAN-leser) eller en Flow.

## Kom i gang med én enhet

Uten HAN-leser velger du **Start with electricity prices** under **Set up PELS**, og så **Heat in the cheapest hours** eller **Schedule devices for cheaper electricity**. Sjekk prisene under **Electricity prices**, velg en enhet og slå på **Price-based control** eller lag en **Smart task**. Se [Kom i gang](/getting-started#use-electricity-prices-without-a-whole-home-meter) for detaljene.

Med HAN-leser:

1. Åpne **Mer > Apper > PELS > Innstillinger** i Homey. På oversikten velger du **Power meter** under **Set up PELS**.
2. Sjekk at PELS viser målingen fra strømmåleren din. Skal du velge måleren selv, åpner du **Power source > Power meter** og velger den under **Whole-home meter**. Bruker du en Flow, sender kortet **Report power usage** effekten i watt.
3. Gå videre med **Continue**, eller velg **Devices** under **Set up PELS** på oversikten. Velg for eksempel en varmtvannsbereder eller elbillader som allerede finnes i Homey. Slå på **Managed by PELS** for enheten.
4. Vil du holde deg under et bestemt kapasitetstrinn i nettleien, slår du på **Peak demand target** og setter **Target** til den øvre grensen for trinnet. Prisoppsettet trengs når du velger en funksjon som bruker strømpriser.
5. Åpne **Review setup** og les hva PELS vil gjøre med enheten. Velg **Start managing** for å slå på styringen. Velg **Keep simulating** hvis du først vil se hvordan PELS ville styrt enheten. Du kan starte styringen senere med **Review and start** på oversikten.

**PELS Insights** er en valgfri enhet som viser status i Homey.

## Effektledd, kapasitetsledd og effektgrense

Med **Peak demand target** prøver PELS å holde timesnittet for strøm fra nettet under grensen du velger. Setter du **Target** til 5 kW, begynner PELS å begrense fleksibelt forbruk før timesnittet kommer over 5 kW.

To innstillinger er sentrale:

- **Target**: grensen for timesnittet, oppgitt i kW.
- **Safety margin**: sikkerhetsmarginen under grensen, slik at PELS rekker å reagere før timen kan telle mot et høyere kapasitetstrinn.

## Elbillading

Elbillading er ofte det mest fleksible forbruket i boligen. Derfor er det også et godt sted å starte. Med PELS kan laderen settes opp til å bruke mindre strøm, eller pauses, når huset nærmer seg grensen du har satt.

For ladere med strømkontroll beregner PELS ønsket ladestrøm. Easee, Zaptec, Alfen, Peblar, Enua, Futurehome og flere styrer PELS direkte gjennom laderens Homey-app, uten Flow. For andre ladere sender en Homey Flow verdien fra PELS videre til laderappen. Hvis bilen skal nå et bestemt ladenivå før et klokkeslett, for eksempel 80 % før 07:00, kan du bruke Smart tasks i stedet for fast prisstyring.

Vanlig oppsett:

- slå på **Managed by PELS** for laderen
- sjekk **Control model**: **Automatic** der det tilbys, ellers **EV 1-phase** eller **EV 3-phase** etter hvordan laderen er installert
- bruk innebygd styring der laderen støtter det, ellers send ønsket ladestrøm fra PELS til laderappen med Flow
- bruk Smart tasks når bilen skal være klar til et bestemt tidspunkt

Se [Konfigurer elbillader](/ev-charger) for selve oppsettet. Se også [Homey EV charging without crossing your power limit](/use-cases/homey-ev-charging-power-limit) for et mer konkret bruksområde.

## Varmtvannsbereder

Varmtvannsberedere, gulvvarme og panelovner kan slås av i kortere pauser uten at det påvirker temperaturen eller komforten.

For eksempel kan PELS holde igjen strømforbruket til en varmtvannsbereder i den perioden du lager middag med en induksjonsplatetopp, og la berederen kjøre igjen etterpå. Om du også kun trenger varmtvann på gitte tidspunkt kan PELS sørge for at vannet er oppvarmet til da, og at oppvarmingen skjer i de billigst mulige timene.

## Gulvvarme og panelovn

Gulvvarme passer ofte godt med prisstyring fordi gulvet lagrer varme. PELS kan heve måltemperaturen i billige timer og senke den i dyre timer. Panelovner reagerer raskere og lagrer mindre varme, så de bør normalt styres mer forsiktig.

## Praktisk startpunkt

- gi viktige rom høyere prioritet
- la mindre viktige soner eller varmtvannsbereder begrenses først
- bruk moderate temperaturendringer for prisstyring
- test med **Simulation mode** før PELS får reell kontroll

> **Sikkerhet:** Ikke styr varmtvannsbereder, gulvvarme eller faste elektriske laster med utstyr som ikke er beregnet for belastningen. Fast elektrisk arbeid skal utføres av fagfolk. Husk også temperatur-, hygiene- og sikkerhetskrav for varmtvann; PELS skal planlegge lasten, ikke erstatte trygg varmtvannskontroll.

## Spotpris, nettleie, strømstøtte og Norgespris

PELS kan bruke flere priskilder. I Norge er den innebygde kilden laget for norske strømpriser og kan kombinere spotpris, nettleie, leverandørpåslag, avgifter og valgt ordning for strømstøtte eller Norgespris. Du velger dette i innstillingene.

Velg **Grid company** (nettselskap), **Price area** (prisområde) og **Norway pricing model** (strømstøtte eller Norgespris) under **Settings > Electricity prices**. Uten nettselskap regner PELS uten nettleie. En innstilling du ikke har valgt ennå, er merket **Not chosen yet** og viser hva PELS bruker i stedet. Mangler nettselskap eller prisområde, foreslår PELS dem under **Suggested settings**: nettselskapet ut fra Homeyens plassering, og prisområdet fra Homey Energy. Trykk **Use these** (eller **Use this** når det bare er ett forslag) for å lagre dem. For å finne nettselskapet sender PELS Homeyens koordinater til NVE og Kartverket, bare når du åpner siden.

## Gå videre

Sidene under er foreløpig på engelsk.

- [Kom i gang](/getting-started): installer PELS, velg prisstyring eller koble til måler og sett første effektgrense.
- [Konfigurasjon](/configuration): full oversikt over innstillingene.
- [Konfigurer elbillader](/ev-charger): koble elbillader til PELS med strømkontroll.
- [Smart tasks](/smart-tasks): lad bil, varm rom eller klargjør varmtvann til et bestemt tidspunkt.
- [Kostnadsbesparende funksjoner](/cost-saving-functions): sammenlign effektstyring, daglig budsjett, prisstyring, Smart tasks og billige timer valgt med Flow.
