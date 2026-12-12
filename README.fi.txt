Pörssisähkön hinta vaihtelee, mutta koti ja käyttövesi pitää saada lämpimäksi oikeaan aikaan. PELS ajoittaa sähkölämmityksen, lämpöpumppujen ja lämminvesivaraajien käytön sekä sähköauton latauksen edullisille tunneille. Laitteita ohjataan niiden Homey-sovellusten tarjoamilla toiminnoilla. Esimerkkejä ovat Easeen, Zaptecin, Alfenin, Peblarin, Wallboxin ja Zappin latausasemat sekä Sessyn, Marstek Venus -sarjan, Zenduren, Huawei LUNA2000:n, Sigenergyn ja Anker SOLIXin kotiakut.

Viimeistele käyttöönotto kohdassa Homey > More > Apps > PELS > Settings. Jos yhteensopivassa laitteessa ei ole omaa tehomittausta, sen tehon voi mitata älypistorasialla, ja jos laitteessa on erillinen lämmityskytkin, voit valita sen PELSin käyttöön. Ilman P1-, HAN- tai muuta koko kodin mittaria valitse Start with electricity prices: PELS ajoittaa silloin lämmityksen, lämpimän veden, sähköauton latauksen ja kotiakut sähkön hinnan mukaan ilman tehorajaa.

PELS saa hinnat Homey Energy -toiminnosta, Power by the Hour -sovelluksesta tai Flow-automaatioista. PELS huomioi hintaan sisältyvät ajasta riippuvat siirtomaksut. Lämmitys ja jäähdytys voivat seurata varttihintoja.

Smart tasks -toiminnolla voit asettaa tavoitteeksi esimerkiksi auton 80 prosentin latauksen aamuseitsemäksi, lämpimän huoneen kotiin tullessasi tai tietyn energiamäärän lämminvesivaraajalle. PELS suosii edullisempia ajankohtia, jolloin tehoa on käytettävissä, ja hyödyntää Homeyn ilmoittamaa auton akun varaustasoa, jos se on saatavilla. Schedules-toiminnolla voit luoda tehtäviä tai vaihtaa tilaa tiettyyn kellonaikaan, kerran tai valittuina päivinä. PELS voi aloittaa lämmityksen ennen ajastamaasi tilanvaihtoa.

Saunan lämmitys voi nostaa kulutusta juuri auton latautuessa. Grid import limit seuraa kodin verkosta ottamaa tehoa, ja PELS pienentää lataustehoa, säätää lämmitystä tai keskeyttää vähemmän tärkeiden laitteiden käytön. Ne jatkavat, kun tehoa on taas käytettävissä. Jos maksat sähkönsiirrosta tehomaksua, Capacity limit auttaa tasaamaan kulutushuippuja. Erikseen mitatulle mökille voi asettaa oman tehorajan.

Aurinkopaneelien ylijäämällä voi lämmittää käyttövettä ja huoneita tai ladata autoa. PELS säätää lataustehoa tuotannon mukaan ja huomioi myös verkkoon myydyn sähkön hinnan, vaikka se olisi negatiivinen. PELS jakaa aurinkosähkön ylijäämän laitteiden ja kotiakun kesken valitsemassasi tärkeysjärjestyksessä. Akku voi syöttää sähköä kodin laitteille kulutushuippujen aikana, ja sen latausta rajoitetaan kodin tehorajan mukaan. Jos otat toiminnon käyttöön, PELS voi myös myydä varastoitua sähköä silloin, kun se pienentää kustannuksiasi.

Tiloille, kuten Home, Away ja Night, voi määrittää omat lämpötilat ja laitteiden tärkeysjärjestykset. Flow-automaatiolla tilaa voi vaihtaa esimerkiksi kotoa lähtiessä.

Simulation mode näyttää, miten PELS ohjaisi laitteita, kunnes valitset käyttöönoton lopussa Start managing.
