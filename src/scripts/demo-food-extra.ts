/**
 * More demo dishes, two more restaurants and the offer banners for `seed-food.ts`.
 * Photo file names refer to the local photo folder (default `../food-images`).
 */

export interface ExtraDish {
  sku: string;
  category: string;
  da: string;
  en: string;
  descDa?: string;
  descEn?: string;
  price: number;
  allergens?: string;
  dietary?: string;
  variants?: string;
  groups?: string;
  img: string | null;
}

const P = (n: string) => `5e48b5818af0117f322d7c4ae77977a8 (${n}).jpg`;
const A = (n: string, ext = 'webp') =>
  `1da9a9e826d15157cea1c5bb8696f248${n ? ` (${n})` : ''}.${ext}`;
const B = (n: string) => `27e61c23ec521f1402b99cf98d1d6682 (${n}).jpg`;
const C = (n: string, ext = 'webp') => `9c4d3adb393f25706b737484dc73677e (${n}).${ext}`;
const D = (n: string) => `5283d81c664b43c5f57a3a186d273063${n ? ` (${n})` : ''}.jpg`;

const d = (
  sku: string,
  category: string,
  da: string,
  en: string,
  price: number,
  img: string | null,
  more: Partial<ExtraDish> = {},
): ExtraDish => ({ sku, category, da, en, price, img, ...more });

/** Extra dishes per existing restaurant (by slug). */
export const EXTRA_DISHES: Record<string, ExtraDish[]> = {
  'demo-pizzeria': [
    d('P8', 'Pizza', 'Hawaii', 'Hawaiian', 95, P('9'), {
      descDa: 'Skinke, ananas og mozzarella.',
      descEn: 'Ham, pineapple and mozzarella.',
      allergens: 'gluten;milk',
      variants: 'Lille=95;Stor=115*;Familie=205',
      groups: 'toppings;dressing',
    }),
    d('P9', 'Pizza', 'Kebabpizza', 'Kebab pizza', 99, D(''), {
      descDa: 'Kebab, løg, peberfrugt og hvidløgsdressing.',
      descEn: 'Kebab, onion, peppers and garlic dressing.',
      allergens: 'gluten;milk;eggs',
      variants: 'Lille=99;Stor=119*;Familie=209',
      groups: 'toppings;dressing',
    }),
    d('P10', 'Pizza', 'Prosciutto e peperoni', 'Prosciutto & peppers', 105, P('27'), {
      descDa: 'Prosciutto, grøn peber og mozzarella.',
      descEn: 'Prosciutto, green peppers and mozzarella.',
      allergens: 'gluten;milk',
      dietary: 'spicy_1',
      variants: 'Lille=105;Stor=125*',
      groups: 'toppings;dressing',
    }),
    d('P11', 'Pizza', 'Napoletana', 'Napoletana', 89, C('14'), {
      descDa: 'Tynd napolitansk bund, San Marzano-tomat og fior di latte.',
      descEn: 'Thin Neapolitan base, San Marzano tomato and fior di latte.',
      allergens: 'gluten;milk',
      dietary: 'vegetarian',
      variants: 'Lille=89;Stor=109*',
      groups: 'toppings;dressing',
    }),
    d('P12', 'Pizza', 'Rucola og tomat', 'Rocket & tomato', 95, P('22'), {
      descDa: 'Cherrytomater, frisk rucola og parmesan.',
      descEn: 'Cherry tomatoes, fresh rocket and parmesan.',
      allergens: 'gluten;milk',
      dietary: 'vegetarian',
      variants: 'Lille=95;Stor=115*',
      groups: 'toppings;dressing',
    }),
    d('P13', 'Pizza', 'Pepperoni XL', 'Pepperoni XL', 159, C('16'), {
      descDa: 'Stor 45 cm pepperonipizza – til 3–4 personer.',
      descEn: 'Large 45 cm pepperoni pizza – serves 3–4.',
      allergens: 'gluten;milk',
      dietary: 'spicy_1',
    }),
    d('P14', 'Pizza', 'Speciale della casa', 'House special', 115, C('36'), {
      descDa: 'Pepperoni, skinke, champignon, peberfrugt og oliven.',
      descEn: 'Pepperoni, ham, mushrooms, peppers and olives.',
      allergens: 'gluten;milk',
      variants: 'Lille=115;Stor=135*',
      groups: 'toppings;dressing',
    }),
    d('PM1', 'Familiemenuer', 'Pizzafest til 4', 'Pizza party for 4', 399, C('34'), {
      descDa: 'Fire store pizzaer efter eget valg og 1,5 l sodavand.',
      descEn: 'Four large pizzas of your choice and 1.5 l soft drink.',
      allergens: 'gluten;milk',
    }),
    d('PM2', 'Familiemenuer', 'Pizza & pasta til 2', 'Pizza & pasta for 2', 229, P('68'), {
      descDa: 'En stor pizza, en pasta efter valg og hvidløgsbrød.',
      descEn: 'One large pizza, a pasta of your choice and garlic bread.',
      allergens: 'gluten;milk;eggs',
    }),
    d('PA3', 'Pasta', 'Spaghetti al pomodoro', 'Spaghetti al pomodoro', 95, P('3'), {
      descDa: 'Tomatsauce, basilikum og parmesan.',
      descEn: 'Tomato sauce, basil and parmesan.',
      allergens: 'gluten;milk',
      dietary: 'vegetarian',
    }),
    d('AN1', 'Antipasti', 'Antipasti misti', 'Mixed antipasti', 119, C('21'), {
      descDa: 'Parmaskinke, salami, friterede calamari og oliven.',
      descEn: 'Parma ham, salami, fried calamari and olives.',
      allergens: 'gluten;molluscs;milk',
    }),
    d('S2', 'Salater', 'Caesarsalat', 'Caesar salad', 89, P('82'), {
      descDa: 'Romaine, kylling, croutoner og parmesandressing.',
      descEn: 'Romaine, chicken, croutons and parmesan dressing.',
      allergens: 'gluten;milk;eggs;fish',
    }),
  ],
  'demo-burger': [
    d('B9', 'Burgere', 'Sesam cheeseburger', 'Sesame cheeseburger', 105, P('40'), {
      descDa: 'Sesambolle, cheddar, tomat og hjemmelavet dressing.',
      descEn: 'Sesame bun, cheddar, tomato and house dressing.',
      allergens: 'gluten;milk;sesame;eggs',
    }),
    d('B10', 'Burgere', 'Brunch burger med æg', 'Brunch burger with egg', 125, P('51'), {
      descDa: 'Bøf, bacon, spejlæg og avocado.',
      descEn: 'Patty, bacon, fried egg and avocado.',
      allergens: 'gluten;eggs;milk',
    }),
    d('B11', 'Burgere', 'Kyllingesandwich', 'Chicken sandwich', 99, D('8'), {
      descDa: 'Grillet kylling i fladbrød med pommes frites.',
      descEn: 'Grilled chicken in flatbread with fries.',
      allergens: 'gluten;eggs',
    }),
    d('B12', 'Burgere', 'Chicken tenders i brød', 'Chicken tenders in a bun', 109, P('87'), {
      descDa: 'Sprøde kyllingestrimler, salat og honning-sennep.',
      descEn: 'Crispy chicken strips, lettuce and honey mustard.',
      allergens: 'gluten;eggs;mustard',
    }),
    d('B13', 'Menuer', 'Burgermix til 4', 'Burger mix for 4', 429, C('3', 'jpg'), {
      descDa: 'Fire burgere, wings, pommes frites og dips.',
      descEn: 'Four burgers, wings, fries and dips.',
      allergens: 'gluten;milk;eggs;mustard',
    }),
    d('B14', 'Menuer', 'Burger & grillkylling', 'Burger & grilled chicken', 239, A('1', 'jpg'), {
      descDa: 'To burgere, halv grillkylling, salat og pommes frites.',
      descEn: 'Two burgers, half grilled chicken, salad and fries.',
      allergens: 'gluten;milk;eggs',
    }),
    d('B15', 'Menuer', 'Burgertallerken med pommes', 'Burger plate with fries', 135, C('32'), {
      descDa: 'Cheeseburger, pommes frites og coleslaw.',
      descEn: 'Cheeseburger, fries and coleslaw.',
      allergens: 'gluten;milk;eggs',
    }),
    d('B16', 'Hotdogs', 'Hotdog-menu', 'Hot dog meal', 89, A('18'), {
      descDa: 'To hotdogs med sprøde løg, pommes frites og dip.',
      descEn: 'Two hot dogs with crispy onions, fries and dip.',
      allergens: 'gluten;mustard;eggs',
    }),
  ],
  'demo-sushi': [
    d('SU11', 'Sushi', 'Nigiri & maki mix (18 stk.)', 'Nigiri & maki mix (18 pcs)', 219, B('7'), {
      descDa: 'Laks og tun nigiri, sesam-maki og tempura.',
      descEn: 'Salmon and tuna nigiri, sesame maki and tempura.',
      allergens: 'fish;sesame;soybeans;gluten',
    }),
    d('SU12', 'Sushi', 'Sushi party (40 stk.)', 'Sushi party (40 pcs)', 449, D('9'), {
      descDa: 'Maki, uramaki, gyoza og kyllingespyd – til 4.',
      descEn: 'Maki, uramaki, gyoza and chicken skewers – for 4.',
      allergens: 'fish;crustaceans;sesame;soybeans;gluten;eggs',
    }),
    d('SU13', 'Sushi', 'Chefens udvalg', "Chef's selection", 259, C('12'), {
      descDa: 'Dagens nigiri, signaturrulle og wakame.',
      descEn: "Today's nigiri, signature roll and wakame.",
      allergens: 'fish;sesame;soybeans;eggs',
    }),
    d('SU14', 'Bento', 'Bento box', 'Bento box', 169, C('20'), {
      descDa: 'Ramen, sushi, teriyaki og salat i én boks.',
      descEn: 'Ramen, sushi, teriyaki and salad in one box.',
      allergens: 'fish;gluten;eggs;soybeans;sesame',
    }),
    d('SU15', 'Ramen', 'Shoyu ramen', 'Shoyu ramen', 129, C('5'), {
      descDa: 'Klar sojabouillon, kylling og bambusskud.',
      descEn: 'Clear soy broth, chicken and bamboo shoots.',
      allergens: 'gluten;eggs;soybeans',
    }),
    d('SU16', 'Ramen', 'Ramen-trio til deling', 'Ramen trio for sharing', 359, P('31'), {
      descDa: 'Tonkotsu, miso og shoyu – med gyoza.',
      descEn: 'Tonkotsu, miso and shoyu – with gyoza.',
      allergens: 'gluten;eggs;soybeans;sesame',
    }),
    d('SU17', 'Ramen', 'Tantanmen', 'Tantanmen', 139, P('6'), {
      descDa: 'Krydret sesam-ramen med hakket svinekød.',
      descEn: 'Spicy sesame ramen with minced pork.',
      allergens: 'gluten;eggs;soybeans;sesame',
      dietary: 'spicy_2',
    }),
    d(
      'SU18',
      'Varme retter',
      'Glaseret svinebryst med nudler',
      'Glazed pork belly with noodles',
      159,
      B('15'),
      {
        descDa: 'Langtidsbraiseret svinebryst, nudler og pak choi.',
        descEn: 'Slow-braised pork belly, noodles and pak choi.',
        allergens: 'gluten;soybeans;sesame',
      },
    ),
    d('SU19', 'Småretter', 'Gyoza & edamame', 'Gyoza & edamame', 89, A(''), {
      descDa: 'Stegte gyoza, edamame og dip.',
      descEn: 'Pan-fried gyoza, edamame and dip.',
      allergens: 'gluten;soybeans;sesame',
    }),
  ],
  'demo-thai-wok': [
    d('T11', 'Forretter', 'Dim sum mix (12 stk.)', 'Dim sum mix (12 pcs)', 129, A('4'), {
      descDa: 'Bao, har gow, forårsruller og suppe.',
      descEn: 'Bao, har gow, spring rolls and soup.',
      allergens: 'gluten;crustaceans;soybeans',
    }),
    d('T12', 'Forretter', 'Friske rispapirruller', 'Fresh summer rolls', 69, P('86'), {
      descDa: 'Rejer, urter og risnudler med peanutdip.',
      descEn: 'Shrimp, herbs and rice noodles with peanut dip.',
      allergens: 'crustaceans;peanuts;fish',
    }),
    d(
      'T13',
      'Wok & nudler',
      'Wok med kylling og grøntsager',
      'Chicken & vegetable stir-fry',
      119,
      C('22'),
      {
        descDa: 'Kylling, broccoli og gulerod i hvidløgssauce.',
        descEn: 'Chicken, broccoli and carrot in garlic sauce.',
        allergens: 'soybeans;gluten',
      },
    ),
    d('T14', 'Wok & nudler', 'Sød-sur kylling', 'Sweet & sour chicken', 115, P('7'), {
      descDa: 'Sprød kylling med ananas, peberfrugt og ris.',
      descEn: 'Crispy chicken with pineapple, peppers and rice.',
      allergens: 'gluten;eggs;soybeans',
    }),
    d('T15', 'Wok & nudler', 'Nudelboks med rejer', 'Shrimp noodle box', 109, P('119'), {
      descDa: 'Wokstegte nudler med rejer og forårsløg.',
      descEn: 'Wok-fried noodles with shrimp and spring onions.',
      allergens: 'gluten;crustaceans;soybeans;eggs',
    }),
    d('T16', 'Wok & nudler', 'Bibimbap', 'Bibimbap', 125, P('60'), {
      descDa: 'Koreansk risbowl med oksekød, grøntsager og spejlæg.',
      descEn: 'Korean rice bowl with beef, vegetables and fried egg.',
      allergens: 'eggs;soybeans;sesame',
      dietary: 'spicy_1',
    }),
    d('T17', 'Grill', 'Bulgogi på jernplade', 'Sizzling bulgogi', 155, P('47'), {
      descDa: 'Marineret oksekød på varm plade med ris.',
      descEn: 'Marinated beef on a hot plate with rice.',
      allergens: 'soybeans;sesame;gluten',
    }),
    d('T18', 'Grill', 'Sprød and med grøntsager', 'Crispy duck with vegetables', 165, P('56'), {
      descDa: 'Halv sprød and, wokgrøntsager og hoisin.',
      descEn: 'Half crispy duck, wok vegetables and hoisin.',
      allergens: 'gluten;soybeans',
    }),
    d('T19', 'Menuer', 'Wokmenu med forårsruller', 'Wok meal with spring rolls', 139, P('78'), {
      descDa: 'Wokret efter valg, forårsruller og iste.',
      descEn: 'Wok dish of your choice, spring rolls and iced tea.',
      allergens: 'gluten;soybeans',
    }),
  ],
  'demo-mezze': [
    d('M9', 'Ruller & pita', 'Kebab i brød', 'Kebab in bread', 75, P('100'), {
      descDa: 'Kebab, pommes frites, salat og dressing i brød.',
      descEn: 'Kebab, fries, salad and dressing in bread.',
      allergens: 'gluten;eggs;milk',
      dietary: 'halal',
    }),
    d('M10', 'Tallerkener', 'Kebab med pommes frites', 'Kebab with fries', 125, P('134'), {
      descDa: 'Kebab, pommes frites, falafel og pita.',
      descEn: 'Kebab, fries, falafel and pita.',
      allergens: 'gluten;sesame;eggs',
      dietary: 'halal',
    }),
    d('M11', 'Tallerkener', 'Shish kebab-tallerken', 'Shish kebab plate', 159, P('23'), {
      descDa: 'Grillspyd, bulgur, salat og cacik.',
      descEn: 'Grilled skewers, bulgur, salad and cacik.',
      allergens: 'gluten;milk',
      dietary: 'halal',
    }),
    d(
      'M12',
      'Tallerkener',
      'Persisk safranris med kylling',
      'Persian saffron rice with chicken',
      149,
      P('111'),
      {
        descDa: 'Safranris, berberis, grillet kylling og yoghurt.',
        descEn: 'Saffron rice, barberries, grilled chicken and yoghurt.',
        allergens: 'milk',
        dietary: 'halal',
      },
    ),
    d('M13', 'Tallerkener', 'Grillspyd med ris', 'Skewers with rice', 145, C('9'), {
      descDa: 'Kylling- og lammespyd med ris og salat.',
      descEn: 'Chicken and lamb skewers with rice and salad.',
      allergens: 'none',
      dietary: 'halal',
    }),
    d('M14', 'Fisk', 'Grillet havbrasen', 'Grilled sea bream', 179, C('6'), {
      descDa: 'Hel grillet fisk med ris og salat.',
      descEn: 'Whole grilled fish with rice and salad.',
      allergens: 'fish',
    }),
    d('M15', 'Fisk', 'Fisk med krydderris', 'Fish with spiced rice', 165, C('10'), {
      descDa: 'Krydret fisk, gule ris og tabbouleh.',
      descEn: 'Spiced fish, yellow rice and tabbouleh.',
      allergens: 'fish;gluten',
    }),
    d('M16', 'Mezze', 'Falafelsalat', 'Falafel salad', 99, P('53'), {
      descDa: 'Falafel, salat, tahin og granatæble.',
      descEn: 'Falafel, salad, tahini and pomegranate.',
      allergens: 'sesame',
      dietary: 'vegan',
    }),
  ],
  'demo-curry-house': [
    d('I9', 'Karry', 'Chicken korma', 'Chicken korma', 139, P('55'), {
      descDa: 'Mild karry med cashew og fløde.',
      descEn: 'Mild curry with cashew and cream.',
      allergens: 'milk;nuts',
    }),
    d('I10', 'Karry', 'Chicken tikka masala', 'Chicken tikka masala', 139, P('62'), {
      descDa: 'Grillet kylling i krydret tomatsauce.',
      descEn: 'Grilled chicken in a spiced tomato sauce.',
      allergens: 'milk',
      dietary: 'spicy_1',
    }),
  ],
  'demo-taqueria': [
    d('X6', 'Til deling', 'Loaded nachos', 'Loaded nachos', 119, P('25'), {
      descDa: 'Nachos med ost, jalapeños, salsa og crema.',
      descEn: 'Nachos with cheese, jalapeños, salsa and crema.',
      allergens: 'milk',
      dietary: 'vegetarian;spicy_1',
    }),
    d('X7', 'Bowls', 'Burrito bowl', 'Burrito bowl', 115, P('109'), {
      descDa: 'Ris, sorte bønner, majs, feta og grillet kylling.',
      descEn: 'Rice, black beans, corn, feta and grilled chicken.',
      allergens: 'milk',
    }),
  ],
  'demo-cafe': [
    d(
      'C11',
      'Bagels & sandwich',
      'Sandwich med kylling og avocado',
      'Chicken & avocado sandwich',
      89,
      B('5'),
      {
        descDa: 'Grovbolle, kylling, avocado og æg.',
        descEn: 'Wholegrain roll, chicken, avocado and egg.',
        allergens: 'gluten;eggs',
      },
    ),
    d('C12', 'Bagels & sandwich', 'Rugbrødsmad & salat', 'Rye bread & salad', 85, P('93'), {
      descDa: 'Rugbrød med pålæg og dagens salat.',
      descEn: 'Rye bread with toppings and the salad of the day.',
      allergens: 'gluten;eggs;milk',
    }),
    d('C13', 'Bagels & sandwich', 'Lang sandwich', 'Long sub', 99, P('116'), {
      descDa: 'Grillet baguette med skinke, ost og salat.',
      descEn: 'Grilled baguette with ham, cheese and salad.',
      allergens: 'gluten;milk',
    }),
    d('C14', 'Bagels & sandwich', 'Bagel-morgenmad', 'Bagel breakfast', 79, P('50'), {
      descDa: 'Bagel med flødeost og rødløg, plus kaffe.',
      descEn: 'Bagel with cream cheese and red onion, plus coffee.',
      allergens: 'gluten;milk;sesame',
    }),
    d('C15', 'Bagels & sandwich', 'Sandwichkurv til 4', 'Sandwich basket for 4', 319, C('4'), {
      descDa: 'Fire sandwiches, chips og salat.',
      descEn: 'Four sandwiches, crisps and salad.',
      allergens: 'gluten;milk;eggs',
    }),
    d('C16', 'Morgenmad', 'Paninitallerken', 'Panini plate', 109, P('128'), {
      descDa: 'Panini, hummus, salat og frugt.',
      descEn: 'Panini, hummus, salad and fruit.',
      allergens: 'gluten;sesame;milk',
    }),
    d('C17', 'Morgenmad', 'Stor brunch', 'Big brunch', 169, P('1'), {
      descDa: 'Rundstykker, pålæg, æg, yoghurt og juice.',
      descEn: 'Rolls, cold cuts, eggs, yoghurt and juice.',
      allergens: 'gluten;milk;eggs',
    }),
    d('C18', 'Kager', 'Tærter & pies', 'Tarts & pies', 59, P('32'), {
      descDa: 'Dagens hjemmebagte tærte.',
      descEn: "Today's homemade pie.",
      allergens: 'gluten;milk;eggs',
    }),
    d('C19', 'Kager', 'Desserttallerken', 'Dessert platter', 129, P('73'), {
      descDa: 'Udvalg af kager, mousse og frisk frugt – til 2.',
      descEn: 'A selection of cakes, mousse and fresh fruit – for 2.',
      allergens: 'gluten;milk;eggs;nuts',
    }),
  ],
};

interface ExtraRestaurant {
  slug: string;
  name: string;
  cuisines: string[];
  street: string;
  postcode: string;
  city: string;
  lat: number;
  lng: number;
  descDa: string;
  descEn: string;
  color: string;
  initials: string;
  cover: string;
  prepMinutes: number;
  dishes: ExtraDish[];
}

const drinks = (prefix: string): ExtraDish[] => [
  d(`${prefix}-D1`, 'Drikke', 'Sodavand 0,33 l', 'Soft drink 0.33 l', 25, null, {
    allergens: 'none',
  }),
  d(`${prefix}-D2`, 'Drikke', 'Danskvand 0,5 l', 'Sparkling water 0.5 l', 22, null, {
    allergens: 'none',
    dietary: 'vegan',
  }),
];

export const EXTRA_RESTAURANTS: ExtraRestaurant[] = [
  {
    slug: 'demo-grill',
    name: 'Demo Grill & BBQ',
    cuisines: ['grill', 'burger'],
    street: 'Nørrebrogade 20',
    postcode: '2200',
    city: 'København N',
    lat: 55.6891,
    lng: 12.5552,
    descDa: 'Spareribs, steaks og grillretter fra trækulsgrillen.',
    descEn: 'Spareribs, steaks and dishes from the charcoal grill.',
    color: '#78350F',
    initials: 'GB',
    cover: C('17'),
    prepMinutes: 25,
    dishes: [
      d('G1', 'Grill', 'Spareribs med pommes frites', 'Spareribs with fries', 189, P('72'), {
        descDa: 'Glaserede ribs, pommes frites og coleslaw.',
        descEn: 'Glazed ribs, fries and coleslaw.',
        allergens: 'mustard;celery',
      }),
      d('G2', 'Grill', 'BBQ-platte til 2', 'BBQ platter for 2', 349, C('17'), {
        descDa: 'Ribs, pulled pork, kyllingevinger og majskolber.',
        descEn: 'Ribs, pulled pork, chicken wings and corn.',
        allergens: 'mustard;gluten',
      }),
      d('G3', 'Grill', 'Bøf med bearnaise', 'Steak with béarnaise', 229, C('2'), {
        descDa: '250 g oksebøf, bearnaise og pommes frites.',
        descEn: '250 g beef steak, béarnaise and fries.',
        allergens: 'eggs;milk',
      }),
      d('G4', 'Grill', 'Grillet laks', 'Grilled salmon', 199, C('11'), {
        descDa: 'Laks, asparges og kartoffelmos.',
        descEn: 'Salmon, asparagus and mashed potatoes.',
        allergens: 'fish;milk',
      }),
      d('G5', 'Burgere & sandwich', 'Pulled pork sandwich', 'Pulled pork sandwich', 129, C('28'), {
        descDa: 'Pulled pork, pickles og BBQ-sauce.',
        descEn: 'Pulled pork, pickles and BBQ sauce.',
        allergens: 'gluten;mustard',
      }),
      d('G6', 'Burgere & sandwich', 'Clubsandwich', 'Club sandwich', 119, C('4'), {
        descDa: 'Kylling, bacon, æg og salat med chips.',
        descEn: 'Chicken, bacon, egg and salad with crisps.',
        allergens: 'gluten;eggs',
      }),
      d('G7', 'Tilbehør', 'Fish & chips', 'Fish & chips', 139, C('4', 'jpg'), {
        descDa: 'Sprød torsk, pommes frites og remoulade.',
        descEn: 'Crispy cod, fries and remoulade.',
        allergens: 'fish;gluten;eggs;mustard',
      }),
      ...drinks('G'),
    ],
  },
  {
    slug: 'demo-salat',
    name: 'Demo Salat & Bowl',
    cuisines: ['salad', 'vegetarian', 'vegan'],
    street: 'Falkoner Allé 1',
    postcode: '2000',
    city: 'Frederiksberg',
    lat: 55.6806,
    lng: 12.5355,
    descDa: 'Sunde salater, grainbowls og friskpressede juicer.',
    descEn: 'Healthy salads, grain bowls and fresh juices.',
    color: '#166534',
    initials: 'SB',
    cover: P('69'),
    prepMinutes: 10,
    dishes: [
      d('SB1', 'Bowls', 'Grøn proteinbowl', 'Green protein bowl', 105, P('69'), {
        descDa: 'Quinoa, avocado, edamame og tahin.',
        descEn: 'Quinoa, avocado, edamame and tahini.',
        allergens: 'sesame;soybeans',
        dietary: 'vegan',
      }),
      d('SB2', 'Bowls', 'Laksebowl', 'Salmon bowl', 125, C('5', 'jpg'), {
        descDa: 'Ris, laks, rødkål, radiser og sesam.',
        descEn: 'Rice, salmon, red cabbage, radish and sesame.',
        allergens: 'fish;sesame;soybeans',
      }),
      d('SB3', 'Salater', 'Græsk salat', 'Greek salad', 95, P('109'), {
        descDa: 'Feta, oliven, agurk, tomat og rødløg.',
        descEn: 'Feta, olives, cucumber, tomato and red onion.',
        allergens: 'milk',
        dietary: 'vegetarian',
      }),
      d('SB4', 'Salater', 'Kyllingesalat med falafel', 'Chicken salad with falafel', 109, C('23'), {
        descDa: 'Salat, kylling, falafel og yoghurtdressing.',
        descEn: 'Lettuce, chicken, falafel and yoghurt dressing.',
        allergens: 'milk;sesame;gluten',
      }),
      d('SB5', 'Salater', 'Rødbedesalat med gedeost', 'Beetroot & goat cheese salad', 99, P('93'), {
        descDa: 'Rødbeder, gedeost, valnødder og spinat.',
        descEn: 'Beetroot, goat cheese, walnuts and spinach.',
        allergens: 'milk;nuts',
        dietary: 'vegetarian',
      }),
      d('SB6', 'Menuer', 'Salatbuffet til 4', 'Salad buffet for 4', 389, P('53'), {
        descDa: 'Fire store salater, brød og dressinger.',
        descEn: 'Four large salads, bread and dressings.',
        allergens: 'gluten;milk;sesame',
      }),
      d('SB7', 'Drikke', 'Grøn juice', 'Green juice', 45, null, {
        allergens: 'none',
        dietary: 'vegan',
      }),
      d('SB8', 'Drikke', 'Ingefærshot', 'Ginger shot', 25, null, {
        allergens: 'none',
        dietary: 'vegan',
      }),
    ],
  },
];

/** Offer banners on the home page (images from the photo folder; links to the restaurants). */
export const BANNERS = [
  {
    titleDa: 'Pizzafest til 4 – kun 399 kr.',
    titleEn: 'Pizza party for 4 – just 399 kr.',
    image: C('34'),
    link: '/r/demo-pizzeria',
  },
  {
    titleDa: 'Nyt: ramen og bento hos Demo Sushi',
    titleEn: 'New: ramen and bento at Demo Sushi',
    image: P('31'),
    link: '/r/demo-sushi',
  },
  {
    titleDa: 'Brunch hele dagen hos Demo Café',
    titleEn: 'Brunch all day at Demo Café',
    image: P('90'),
    link: '/r/demo-cafe',
  },
  {
    titleDa: 'BBQ-platte til 2 fra trækulsgrillen',
    titleEn: 'BBQ platter for 2 from the charcoal grill',
    image: C('17'),
    link: '/r/demo-grill',
  },
];
