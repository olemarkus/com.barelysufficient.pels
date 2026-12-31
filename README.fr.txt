Comment profiter des heures creuses sans dépasser la puissance souscrite en kVA ? PELS ajuste la recharge de votre voiture en fonction de la consommation mesurée par votre compteur. Si vous donnez la priorité au chauffe-eau, PELS réduit le courant de charge pendant la chauffe, puis l’augmente automatiquement dès que la puissance disponible le permet.

PELS coordonne les appareils de différentes marques via leurs applications Homey. Vous pouvez ainsi gérer ensemble une pompe à chaleur, des thermostats et une borne de recharge Easee, Zaptec, Alfen, Peblar, Wallbox ou Zappi. En triphasé avec neutre, PELS peut aussi alléger la charge sur une phase grâce aux mesures par phase du compteur.

Vous pouvez programmer la recharge et le chauffage sans relier votre compteur à Homey. PELS utilise les tarifs heures pleines et heures creuses fournis par Homey Energy, Power by the Hour ou vos Flows. Vous fixez par exemple un objectif de charge de 80 % pour 7 h. PELS tient compte du niveau de charge transmis par la voiture et privilégie les créneaux les moins chers avant votre départ.

Vous choisissez les températures et les priorités pour chaque mode. Si vous programmez la fin du mode Absence à 18 h, PELS peut relancer le chauffage à l’avance. Vous pouvez aussi changer de mode ou fixer une température à atteindre à une heure précise depuis un Flow Homey.

Pour favoriser l’autoconsommation, PELS répartit le surplus photovoltaïque entre le chauffe-eau, la voiture et la batterie domestique selon vos priorités. Le calcul tient compte du prix de vente du surplus, même négatif. PELS peut utiliser l’énergie stockée pour limiter les pointes de consommation et coordonne plusieurs batteries pour éviter que l’une recharge l’autre. Il gère notamment les batteries Sessy, Marstek Venus, Zendure, Huawei LUNA2000, Sigenergy et Anker SOLIX.

Le pilotage s’effectue sur votre Homey. Après l’installation, ouvrez Homey > Plus > Apps > PELS > Paramètres. Le mode simulation vous permet de voir comment PELS gérerait vos appareils avant d’activer le pilotage.
