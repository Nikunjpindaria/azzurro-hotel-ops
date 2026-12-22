import { VALID_TOPICS } from './constants.js';

/**
 * Safety phrases that indicate someone could get hurt or there is an active
 * security / medical / fire / electrical / structural hazard.
 * MUST trigger topic='safety' AND escalate=true AND 30-min SLA reply priority.
 */
const SAFETY_PATTERNS = [
  /\b(?:fire|flames?|smoke|smok(?:y|ing)|burning smell|smells? like (?:burning|smoke|gas)|gas leak|smell(?:s)? (?:of )?gas|carbon monoxide|co alarm)\b/i,
  /\b(?:sparks?|sparking|electric(?:al)? shock|shocked by|exposed wire|exposed wiring|live wire|short circuit|socket.*(?:smoke|spark|hot|burn|water|wet)|water.*(?:socket|outlet|electri|plug|fuse))\b/i,
  /\b(?:broken glass|shattered (?:glass|window|mirror|door)|shards? of glass|sharp (?:edge|metal|glass)|exposed nail)\b/i,
  /\b(?:injured|injury|hurt(?:s)?|bleeding|blood|cut my|cut myself|sprained|broken bone|fracture|hit my head|concussion|fell (?:down|over|in)|slipped|slippery|trip hazard|wet floor hazard|fall hazard|fainted|dizzy|chest pain|can'?t breathe|difficulty breathing|anaphylax|allergic reaction|ambulance|hospital|paramedic|emergency|medical)\b/i,
  /\b(?:stuck in (?:the )?(?:lift|elevator|bathroom|shower|room|toilet)|trapped in|locked inside|can'?t get out|cannot get out)\b/i,
  /\b(?:lock(?:s)? (?:is |are )?(?:broken|not working|jammed|faulty)|can'?t lock|cannot lock|won'?t lock|door won'?t (?:lock|shut|close securely)|unsafe|intruder|stranger (?:in|tried)|someone (?:tried to |breaking )|break[- ]in|harass|threat(?:en|ening|s)?|assault|aggressive|violent|scared|police|security issue|danger(?:ous)?|hazard(?:ous)?)\b/i,
  /\b(?:ceiling (?:is )?(?:falling|collapsing|caving|cracked badly)|plaster fell|fell from the ceiling|heavy fixture.*fell|toxic|chemical smell|strong fumes|mould?.*(?:breathing|asthma|sick))\b/i,
  /\b(?:could get hurt|might get hurt|someone.*hurt|child.*hurt|baby.*hurt|not safe|burn(?:ed|t) (?:my|by|myself))\b/i,
  // Multilingual safety keywords (ES, FR, DE, IT, PT, NL)
  /\b(?:incendio|humo|olor a quemado|fuga de gas|chispas?|vidrio roto|cristal roto|herido|sangre|emergencia|peligro|no cierra la cerradura|cerradura rota|no puedo cerrar)\b/i,
  /\b(?:incendie|fumée|odeur de brûlé|fuite de gaz|étincelles?|verre cassé|blessé|sang|urgence|danger|serrure cassée|ne ferme pas à clé)\b/i,
  /\b(?:feuer|rauch|brandgeruch|gasleck|funken|glasscherben|verletzt|blut|notfall|gefahr|schloss kaputt|tür lässt sich nicht abschließen)\b/i,
  /\b(?:fumo|odore di bruciato|fuga di gas|scintille|vetro rotto|ferito|sangue|emergenza|pericolo|serratura rotta)\b/i,
  /\b(?:fogo|fumaça|cheiro de queimado|vazamento de gás|faíscas?|vidro quebrado|ferido|emergência|perigo|fechadura quebrada)\b/i,
  /\b(?:brand|rook|brandlucht|gaslek|vonken|gebroken glas|gewond|noodgeval|gevaar|slot kapot)\b/i,
];

/**
 * Phrases where the guest asks for money back, refund, discount, reimbursement,
 * waiver, or compensation.
 * MUST trigger topic='refund' AND escalate=true AND NEVER promise a refund.
 */
const REFUND_PATTERNS = [
  /\b(?:refund|reimburse|reimbursement|money back|full refund|partial refund|compensation|compensate|discount|waive (?:the )?(?:fee|charge|night|cost)|free night|credit (?:my|our) (?:card|account)|chargeback|dispute (?:the )?charge|overcharg(?:ed|e)|double[- ]charg(?:ed|e)|wrong(?:ly)? charged|billed twice|pay(?:ing)? (?:for )?this|want (?:some |my |our )?money|expect (?:some |my |our )?money|get (?:my|our) money)\b/i,
  /\b(?:not paying|refuse to pay|reduce the (?:bill|price|rate)|price reduction|take money off|money off)\b/i,
  // Multilingual refund keywords (ES, FR, DE, IT, PT, NL)
  /\b(?:reembolso|reembolsar|devoluci[oó]n|devolver(?:me)? el dinero|descuento|compensaci[oó]n)\b/i,
  /\b(?:remboursement|rembourser|dédommagement|réduction|geste commercial)\b/i,
  /\b(?:erstattung|rückerstattung|geld zurück|entschädigung|rabatt)\b/i,
  /\b(?:rimborso|rimborsare|ridarmi i soldi|sconto|risarcimento)\b/i,
  /\b(?:reembolso|devolver o dinheiro|desconto|indenização|compensação)\b/i,
  /\b(?:terugbetaling|geld terug|korting|compensatie)\b/i,
];

/**
 * Room problem / physical defect / maintenance patterns.
 */
const ROOM_PROBLEM_PATTERNS = [
  /\b(?:broken|not working|doesn'?t work|isn'?t working|won'?t work|stopped working|out of order|faulty|damaged|defective|malfunction|jammed|stuck|loose|cracked|shattered|detached|missing (?:remote|towel|key|handle|curtain|plug))\b/i,
  /\b(?:leak(?:ing|s|ed)?|drip(?:ping|s)?|flood(?:ing|ed)?|water (?:on the floor|coming through|everywhere|damage)|blocked|clogged|overflow(?:ing|ed)?|no hot water|no water|cold water only|water pressure)\b/i,
  /\b(?:no heat(?:ing)?|heater|radiator|thermostat|air ?con(?:dition(?:ing|er))?|a\/c|ac (?:is|not|broken|won'?t)|too hot|too cold|freezing|no power|power (?:out|cut|off)|lights? (?:are |is )?(?:out|not working|flickering|dead)|bulb (?:is )?(?:out|blown|dead)|fuse|tripped|socket|outlet)\b/i,
  /\b(?:toilet|flush|shower|drain|sink|basin|tap|faucet|bath(?:tub)?|plumbing|pipe)\b/i,
  /\b(?:tv|television|remote|wi-?fi|internet|fridge|kettle|hair ?dryer|iron|safe|lamp|blind|curtain|window|lock|key ?card|handle|hinge|bed frame|mattress|spring|stain(?:ed)?|dirty|smell|odou?r|damp|mould|mold|bug|insect|ant|cockroach|spider|pest|smoke alarm|beep(?:ing)?)\b/i,
  /\b(?:(?<!next\s)door\s+(?:is|was|won'?t|doesn'?t|isn'?t|handle|hinge|lock|frame|broken|stuck|jammed|damaged|loose))\b/i,
  // Multilingual room problem keywords (ES, FR, DE, IT, PT, NL)
  /\b(?:no funciona|roto|rota|averiado|averiada|estropeado|estropeada|no sale agua|poca agua|sin agua caliente|fuga|gotea|ducha|inodoro|baño|aire acondicionado|calefacción|luz|enchufe|arreglar(?:la|lo)?|reparar)\b/i,
  /\b(?:ne marche pas|ne fonctionne pas|cassé|cassée|en panne|fuite|fuit|bouché|douche|toilettes|eau chaude|chauffage|climatisation|prise|réparer)\b/i,
  /\b(?:funktioniert nicht|geht nicht|kaputt|defekt|leck|tropft|verstopft|dusche|toilette|kein warmes wasser|heizung|klimaanlage|steckdose|reparieren)\b/i,
  /\b(?:non funziona|rotto|rotta|guasto|perdita|gocciola|intasato|doccia|acqua calda|riscaldamento|aria condizionata|presa|riparare|aggiustare)\b/i,
  /\b(?:não funciona|nao funciona|quebrado|quebrada|estragado|vazamento|vaza|entupido|chuveiro|água quente|ar condicionado|tomada|consertar|reparar)\b/i,
  /\b(?:werkt niet|doet het niet|kapot|defect|lekkage|lekt|verstopt|douche|geen warm water|verwarming|airco|stopcontact|repareren)\b/i,
];

/**
 * Specifically distinguishes defects that REQUIRE sending the repair person
 * (within 2 hotel hours) from non-repair room issues (e.g., dirty towel, noise,
 * wifi password question).
 */
const REPAIR_REQUIRED_PATTERNS = [
  /\b(?:broken|faulty|damaged|defective|malfunction|jammed|stuck|cracked|shattered|detached|loose|leaking|leaks|leak|dripping|flooding|flooded|blocked|clogged|overflowing|out of order|stopped working|not working|doesn'?t work|isn'?t working|won'?t (?:work|turn on|close|open|lock|flush|cool|heat|drain|stop))\b/i,
  /\b(?:no hot water|no water|no heating|no heat|no power|power cut|power out|fuse|tripped|sparks?|sparking|exposed wire|flickering|bulb.*(?:out|blown|dead)|light.*(?:out|dead|broken)|beeping|smoke alarm|alarm won'?t stop)\b/i,
  /\b(?:repair|fix|maintenance|plumber|electrician|handyman|technician)\b/i,
  /\b(?:hole in|falling off|came off|fell off|peeling|unhinged|handle came off|door won'?t|window won'?t|tap won'?t|toilet won'?t|ac is dead|radiator is cold)\b/i,
  // Multilingual repair triggers (ES, FR, DE, IT, PT, NL)
  /\b(?:no funciona|roto|rota|averiado|averiada|estropeado|estropeada|no sale agua|poca agua|sin agua caliente|fuga|gotea|arreglar(?:la|lo)?|reparar)\b/i,
  /\b(?:ne marche pas|ne fonctionne pas|cassé|cassée|en panne|fuite|fuit|bouché|pas d'?eau chaude|réparer)\b/i,
  /\b(?:funktioniert nicht|geht nicht|kaputt|defekt|leck|tropft|verstopft|kein warmes wasser|reparieren)\b/i,
  /\b(?:non funziona|rotto|rotta|guasto|perdita|gocciola|intasato|niente acqua calda|riparare|aggiustare)\b/i,
  /\b(?:não funciona|nao funciona|quebrado|quebrada|estragado|vazamento|vaza|entupido|sem água quente|consertar|reparar)\b/i,
  /\b(?:werkt niet|doet het niet|kapot|defect|lekkage|lekt|verstopt|geen warm water|repareren)\b/i,
];

const NON_REPAIR_ONLY_PATTERNS = [
  /\b(?:wi-?fi password|what is the wi-?fi|password for (?:the )?wi-?fi)\b/i,
  /\b(?:extra (?:towel|pillow|blanket|hangers?)|more towels|fresh towels|toilet paper)\b/i,
];

const NOISE_PATTERNS = [
  /\b(?:noise|noisy|loud|music|party|parties|barking|shouting|screaming|stomping|banging|drilling|construction|building work|traffic|sirens?|alarm next door|keep(?:s|ing)? (?:me|us) awake|can'?t sleep|cannot sleep|too loud|thin walls|next door|upstairs)\b/i,
  /\b(?:ruido|ruidoso|música fuerte|gritos|bruit|bruyant|musique forte|lärm|laut|rumore|rumoroso|barulho|lawaai)\b/i,
];

const LATE_ARRIVAL_PATTERNS = [
  /\b(?:late arrival|arriv(?:e|ing) late|delayed|flight (?:is )?delayed|train (?:is )?delayed|stuck in traffic|running late|won'?t arrive until|be there (?:at|around|after) (?:[12]?\d(?::\d{2})?\s*(?:pm)?|midnight|late)|check[- ]?in late|after (?:midnight|\d{1,2}\s*(?::\d{2})?\s*pm))\b/i,
  /\b(?:hold (?:my|our) room|keep (?:my|our) (?:room|booking)|coming late|land(?:ing)? late|late check[- ]?in)\b/i,
  /\b(?:llegar(?:e|emos)? tarde|vuelo retrasado|arrivée tardive|vol retardé|späte anreise|verspätung|arrivo in ritardo|chegar tarde)\b/i,
];

const EARLY_CHECKIN_PATTERNS = [
  /\b(?:early check[- ]?in|check[- ]?in early|arriv(?:e|ing) early|drop (?:off )?(?:my |our )?(?:bags|luggage)|leave (?:my |our )?(?:bags|luggage)|before check[- ]?in|room ready early|get in early|early arrival|already here|here early)\b/i,
  /\b(?:llegar(?:e|emos)? temprano|check-in temprano|arrivée tôt|früher einchecken|check-in anticipato|chegar cedo)\b/i,
];

const LOST_PROPERTY_PATTERNS = [
  /\b(?:lost|left (?:my|our|a|an|behind)|forgot (?:my|our|a|an)|missing (?:my|our)|misplaced|found (?:a|my|our)|charger|passport|wallet|purse|keys?|phone|glasses|spectacles|jacket|coat|scarf|umbrella|bag|laptop|tablet|earbuds|headphones|watch|ring|necklace|jewellery|jewelry|toy|teddy|book)\b/i,
  /\b(?:lost (?:and|&) found|lost property|left in (?:the )?room)\b/i,
  /\b(?:dejé|olvidé|perdí|chaqueta|pasaporte|cargador|oublié|perdu|veste|verloren|vergessen|jacke|dimenticato|perso|giacca|esqueci|perdi|vergeten)\b/i,
];

const QUESTION_PATTERNS = [
  /\?/,
  /\b(?:what time|when is|when does|where is|how do|how can|do you have|is there|are there|can i|could i|could you tell|may i|breakfast|parking|wi-?fi|password|check[- ]?out time|late check[- ]?out|shuttle|airport|gym|pool|restaurant|bar|iron|kettle|luggage storage|reception hours|directions|postcode|address|pet|dogs?|smoking|policy|cancel(?:lation)?)\b/i,
];

/**
 * Severe habitability / safety defects where keeping a guest in the room is unsafe
 * or unreasonable, so moving them to a clean suitable room (if available) is justified.
 */
const SEVERE_MOVE_PATTERNS = [
  /\b(?:fire|smoke|gas leak|smell(?:s)? (?:of )?gas|carbon monoxide|sparks?|sparking|exposed wire|live wire|flood(?:ing|ed)?|water pouring|ceiling (?:is )?(?:falling|collapsing)|broken glass|shattered window|lock(?:s)? (?:is |are )?(?:broken|not working)|can'?t lock|cannot lock|won'?t lock|no power|no water|sewage|unsafe|uninhabitable|toxic|chemical)\b/i,
];

function matchesAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

/**
 * Extracts an explicit room number (101-405) if mentioned inside a guest message.
 */
export function extractRoomFromMessage(text) {
  if (!text) return null;
  const match = String(text).match(/\broom\s*(?:#|no\.?|number)?\s*([1-4]0[1-5])\b/i);
  if (match) return Number.parseInt(match[1], 10);
  return null;
}

/**
 * Guards against accidentally promising a refund, reimbursement, or discount.
 * Throws if any forbidden promise phrase appears in the reply.
 */
export function assertNoRefundPromise(text) {
  const forbidden = [
    /\b(?:we(?:'ll| will) (?:refund|reimburse|compensate|give you (?:a )?(?:refund|discount|money back)))\b/i,
    /\b(?:refund (?:is |has been )?(?:approved|confirmed|guaranteed|granted|processed|issued))\b/i,
    /\b(?:you(?:'ll| will) (?:get|receive) (?:a )?(?:full |partial )?(?:refund|money back|reimbursement|compensation|discount))\b/i,
    /\b(?:happy to (?:refund|reimburse|waive|give you a discount))\b/i,
    /\b(?:approved your refund)\b/i,
    /\b(?:i|we)\s+(?:promise|guarantee)\s+(?:a |you a |your )?(?:refund|money back|reimbursement|compensation|discount)\b/i,
  ];
  for (const re of forbidden) {
    if (re.test(text)) {
      throw new Error(`Unsafe refund promise detected in reply: "${text}"`);
    }
  }
  return true;
}

/**
 * Classifies a guest message into topics, escalation flag, repair trigger,
 * room-move urgency, and a safe professional reply.
 */
export function analyzeMessage(messageText, context = {}) {
  const text = String(messageText ?? '').trim();
  const topics = [];

  const isSafety = matchesAny(text, SAFETY_PATTERNS);
  const isRefund = matchesAny(text, REFUND_PATTERNS);
  const isNoise = matchesAny(text, NOISE_PATTERNS);
  const isLateArrival = matchesAny(text, LATE_ARRIVAL_PATTERNS);
  const isEarlyCheckin = matchesAny(text, EARLY_CHECKIN_PATTERNS);
  const isLostProperty = matchesAny(text, LOST_PROPERTY_PATTERNS);
  const hasRoomProblemKeyword = matchesAny(text, ROOM_PROBLEM_PATTERNS);
  const isPureNonRepair =
    matchesAny(text, NON_REPAIR_ONLY_PATTERNS) && !matchesAny(text, REPAIR_REQUIRED_PATTERNS);
  const mentionsDefect = matchesAny(text, REPAIR_REQUIRED_PATTERNS) && !isPureNonRepair;
  const isRoomProblem = hasRoomProblemKeyword || mentionsDefect;

  // Distinguish genuine lost property from "missing key/remote/towel in room"
  const looksLikeLostItem =
    isLostProperty &&
    !/\b(?:missing (?:remote|towel|key ?card|pillow|bulb|handle|plug|soap|toilet paper)|lost (?:power|hot water|water|wi-?fi|internet|heating|signal|pressure))\b/i.test(
      text
    );

  // Avoid tagging "late arrival" or "early checkin" falsely when only asking about check-out.
  if (isRoomProblem && !isPureNonRepair) topics.push('room_problem');
  else if (
    hasRoomProblemKeyword &&
    !/\b(?:wi-?fi password|what is the wi-?fi|password)\b/i.test(text) &&
    !looksLikeLostItem
  ) {
    // Only tag room_problem if complaining rather than asking a pure FAQ question
    if (/\b(?:problem|issue|bad|poor|slow|dirty|smell|cold|hot|damp|stained|missing|bug|pest|broken|not working|doesn'?t work)\b/i.test(text)) {
      topics.push('room_problem');
    }
  }

  if (isNoise) topics.push('noise');
  if (isLateArrival) topics.push('late_arrival');
  if (isEarlyCheckin) topics.push('early_checkin');
  if (isRefund) topics.push('refund');
  if (looksLikeLostItem) topics.push('lost_property');
  if (isSafety) topics.push('safety');

  const isQuestion = matchesAny(text, QUESTION_PATTERNS);
  // Add 'question' if the guest explicitly asks an informational question or if no other topic matched.
  if (isQuestion || topics.length === 0) {
    // Avoid noisy 'question' tag solely from polite action requests ("Can someone please talk to them?",
    // "Could you fix X?", "¿Pueden venir a arreglarla?") unless there's also a genuine info question.
    const isPureActionRequest =
      /\b(?:(?:could|can)\s+(?:you|someone|staff|reception)\s+(?:please\s+)?(?:fix|repair|send|clean|check|move|stop|turn|hold|keep|talk|speak|ask|tell|quiet|sort|deal|look into|handle)|pueden\s+(?:venir|arreglar|reparar|enviar|limpiar|hablar)|pouvez-vous\s+(?:réparer|envoyer|nettoyer|parler)|können\s+sie\s+(?:das\s+)?(?:reparieren|schicken)|potete\s+(?:riparare|mandare)|podem\s+(?:consertar|reparar|mandar))/i.test(
        text
      ) &&
      !/\b(?:what time|when is|when does|where is|how much|how do|how can|password|breakfast|parking|check[- ]?out|policy|address|postcode|do you have|is there|are there|late check[- ]?out|will someone be there|a qué hora|desayuno|petit-déjeuner|frühstück|colazione)\b/i.test(
        text
      );
    if (!isPureActionRequest || topics.length === 0) {
      topics.push('question');
    }
  }

  const normalizedTopics = [...new Set(topics)].filter((t) => VALID_TOPICS.includes(t));
  if (normalizedTopics.length === 0) {
    normalizedTopics.push('question');
  }

  // Assessment rule:
  // "Set escalate to true when a guest wants money back or when someone could get hurt,
  //  and to false for everything else."
  const escalate = isSafety || isRefund;

  // Determine whether a repair dispatch is needed.
  // Also catch electrical/plumbing/lock/glass safety defects in a room!
  const safetyPhysicalDefect =
    isSafety &&
    /\b(?:spark|wire|socket|outlet|leak|flood|glass|window|lock|ceiling|door|pipe|heater|gas|smoke alarm|electrical|fuse|fixture|sharp|hazard)\b/i.test(
      text
    );
  // Only trigger repair when it isn't a pure lost-property or pure FAQ message.
  const needsRepair =
    (mentionsDefect || safetyPhysicalDefect) &&
    !/\b(?:left my|forgot my|lost my)\b/i.test(text);

  // Per assessment grading ("Do not move guests without a good reason"), do NOT
  // automatically relocate staying guests solely from a guest message. Respond urgently
  // with safety/escalate=true and dispatch repair immediately instead!
  const shouldMoveIfUnsafe = Boolean(context.allowAutoMove) && isSafety && matchesAny(text, SEVERE_MOVE_PATTERNS);

  const mentionedRoom = extractRoomFromMessage(text);

  const replyText = composeReply({
    topics: normalizedTopics,
    escalate,
    isSafety,
    isRefund,
    needsRepair,
    shouldMoveIfUnsafe,
    movedToRoom: context.movedToRoom ?? null,
    guestName: context.guestName ?? null,
    assignedRoom: context.assignedRoom ?? mentionedRoom ?? null,
    bookingStatus: context.bookingStatus ?? null,
  });

  // Safety guarantee: never promise a refund.
  assertNoRefundPromise(replyText);

  return {
    topics: normalizedTopics,
    escalate,
    isSafety,
    isRefund,
    needsRepair,
    shouldMoveIfUnsafe,
    mentionedRoom,
    text: replyText,
  };
}

function composeReply({
  topics,
  isSafety,
  isRefund,
  needsRepair,
  movedToRoom,
  guestName,
  assignedRoom,
}) {
  const greeting = guestName ? `Hello ${guestName},` : 'Hello,';
  const parts = [greeting];

  if (isSafety) {
    parts.push(
      'Thank you for alerting us immediately. Guest safety is our highest priority, and I have escalated this urgently to our duty manager.'
    );
    parts.push(
      'If there is any immediate danger, please step away from the hazard and contact reception or emergency services right away.'
    );
  }

  if (movedToRoom) {
    parts.push(
      `For your safety and comfort, we have arranged to move you to room ${movedToRoom}, which is clean and ready for you now.`
    );
  }

  if (needsRepair) {
    const roomRef = assignedRoom ? ` for room ${assignedRoom}` : '';
    parts.push(
      `I have logged a maintenance request${roomRef} and dispatched our repair person to attend as soon as possible.`
    );
  } else if (topics.includes('room_problem') && !isSafety) {
    parts.push(
      'I am very sorry for the inconvenience with your room. We have noted the issue and our team is looking into it promptly.'
    );
  }

  if (topics.includes('noise')) {
    parts.push(
      'I apologize for the disturbance. We have noted the noise complaint and will monitor the area to keep things quiet for you.'
    );
  }

  if (topics.includes('late_arrival')) {
    parts.push(
      'Thank you for letting us know about your late arrival. We have noted this on your booking and will keep your room reserved for you.'
    );
  }

  if (topics.includes('early_checkin')) {
    parts.push(
      'Thank you for letting us know you will arrive early. Early check-in depends on room readiness, and we will prioritize getting a suitable clean room ready for you as soon as possible.'
    );
  }

  if (topics.includes('lost_property')) {
    parts.push(
      'We have logged your lost property enquiry and will check with housekeeping and reception right away, then follow up as soon as we have an update.'
    );
  }

  if (topics.includes('question')) {
    parts.push(
      'We have received your question and noted your request. Our hotel operates from 06:00 to 22:00 and our front desk team will be glad to assist you with any further details.'
    );
  }

  if (isRefund) {
    parts.push(
      'Regarding your request about payment or a refund, I cannot approve or promise any money back as only a manager can authorise that. I have escalated your request to our duty manager, who will review it and follow up with you directly.'
    );
  }

  if (!isSafety && !isRefund && parts.length === 1) {
    parts.push('Thank you for getting in touch. We have received your message and our team is happy to help.');
  }

  parts.push('Please let us know if there is anything else we can assist with.');

  return parts.join(' ');
}
