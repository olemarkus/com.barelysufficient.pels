PELS zwiększa autokonsumpcję prądu z fotowoltaiki. Na podstawie odczytów z licznika dobiera moc ładowania samochodu do bieżącej nadwyżki. Możesz też dać pierwszeństwo podgrzewaniu wody albo ładowaniu domowego magazynu energii. W zestawieniu zużycia widzisz, ile energii z paneli udało się wykorzystać na miejscu, a ile trafiło do sieci.

Przy taryfie dynamicznej PELS planuje zużycie prądu na podstawie cen z aplikacji Power by the Hour. Stawki z taryfy strefowej możesz przekazać przez Homey Flow. W obu przypadkach PELS uwzględnia zawarte w cenach opłaty dystrybucyjne i podatki. Bierze też pod uwagę cenę sprzedaży energii do sieci, nawet gdy jest ujemna.

Magazyn energii może zasilać dom w godzinach szczytu, a na życzenie także sprzedawać prąd do sieci, gdy to opłacalne. Jeśli masz kilka magazynów, PELS planuje ich ładowanie i rozładowywanie tak, by jeden nie ładował drugiego. PELS współpracuje m.in. z takimi magazynami energii jak Sessy, Marstek Venus, Zendure, Huawei LUNA2000, Sigenergy i Anker SOLIX.

Do sterowania według cen prądu nie musisz podłączać licznika do Homey. Wystarczy określić, do której godziny i do jakiej temperatury ogrzać dom albo do ilu procent naładować auto przed wyjazdem. PELS wybiera tańsze godziny, uwzględniając czas potrzebny na ogrzewanie lub ładowanie.

Gdy Homey odczytuje dane z licznika, PELS pilnuje limitu mocy pobieranej z sieci. Jeśli dasz pierwszeństwo pompie ciepła, PELS może na czas jej pracy zmniejszyć prąd ładowania auta lub wyłączyć bojler. Gdy pobór mocy spadnie, PELS automatycznie zwiększy prąd ładowania lub ponownie włączy bojler. Steruje urządzeniami różnych producentów, w tym ładowarkami Easee, Zaptec, Alfen, Peblar, Wallbox i Zappi.

PELS zarządza energią bezpośrednio na Twoim Homey. Każdy tryb ma własne temperatury i priorytety. Tryby zmieniasz według harmonogramu lub przez Homey Flow. PELS może zacząć ogrzewać dom z wyprzedzeniem, tak by o zaplanowanej porze osiągnąć zadaną temperaturę. Po instalacji otwórz Homey > Więcej > Aplikacje > PELS > Ustawienia. Zanim włączysz sterowanie, możesz sprawdzić w symulacji, jak PELS rozdzieliłby dostępną moc między urządzenia.
