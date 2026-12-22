import { ROOM_SIZE_RANK } from './constants.js';

const FLOOR_WORD_MAP = {
  first: 1,
  ground: 1,
  '1st': 1,
  one: 1,
  '1': 1,
  second: 2,
  '2nd': 2,
  two: 2,
  '2': 2,
  third: 3,
  '3rd': 3,
  three: 3,
  '3': 3,
  fourth: 4,
  '4th': 4,
  four: 4,
  '4': 4,
};

const ORDINAL_TO_FLOOR = {
  '1st': 1,
  '2nd': 2,
  '3rd': 3,
  '4th': 4,
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  ground: 1,
};

function unique(arr) {
  return [...new Set(arr)];
}

/**
 * Checks whether a regex match appears immediately after a negation phrase
 * inside the same clause (e.g. "not on floor 1", "no ground floor", "avoid room 101").
 */
function isNegated(text, index) {
  const prefix = text.slice(Math.max(0, index - 36), index).toLowerCase();
  // Reset negation if there is a clause boundary before the match.
  const clause = prefix.split(/[.,;!?]|(?:\bbut\b|\bhowever\b)/).pop() || '';
  return /\b(?:not|no|never|without|avoid|don'?t|do not|cannot|can'?t|hate|dislike|away from|except|prefer not)\b(?:\s+(?:to|be|want|on|in|at|near|the|a|an|any|put|placed|stay|staying))*\s*$/.test(
    clause
  );
}

/**
 * Returns the maximum of two room type strings by size rank.
 */
export function maxRoomType(a, b) {
  if (!a) return b || 'single';
  if (!b) return a;
  return (ROOM_SIZE_RANK[a] ?? 0) >= (ROOM_SIZE_RANK[b] ?? 0) ? a : b;
}

/**
 * Parses a booking's structured fields + free-text comment into hard and soft
 * room-allocation constraints.
 */
export function parseBookingConstraints(booking) {
  const rawComment = String(booking?.comment ?? '').trim();
  const lower = rawComment.toLowerCase();

  const constraints = {
    stepFree: Boolean(booking?.step_free),
    minRoomType: booking?.room_type || 'single',
    requiredFloors: [], // Room MUST be on one of these floors (intersection logic)
    excludedFloors: [], // Room MUST NOT be on any of these floors
    preferredFloors: [], // Soft preference (e.g. high floor -> [4, 3])
    preferredRooms: [], // Explicit requested room numbers
    excludedRooms: [], // Rooms to avoid
    quiet: false, // Soft preference for quieter rooms (higher floor / non-ground)
    awayFromLift: false, // Soft/hint preference away from elevator/stairs
    awayFromStreet: false, // Soft preference away from ground/street
    needsCotOrExtraBed: false,
    nearRoom: null, // Requested to be near/next to a specific room number
    sameFloorAsRoom: null, // Requested same floor as a specific room number
    nearGuestQuery: null, // Referenced guest name or booking ID
    sameFloorAsGuestQuery: null,
    wantsUpgrade: false, // Soft preference only (never starve higher-tier bookings)
    rawComment,
    matchedSignals: [],
    hasUnparsedComment: false,
  };

  if (constraints.stepFree) {
    constraints.requiredFloors.push(1);
    constraints.matchedSignals.push('booking.step_free');
  }

  // Note: children > 0 is tracked on booking; if a single room is booked with children,
  // bump cautiously only if comment signals extra space/cot/kids OR children >= 2.
  const children = Number(booking?.children ?? 0);
  if (children >= 2 && (ROOM_SIZE_RANK[constraints.minRoomType] ?? 1) < ROOM_SIZE_RANK.family) {
    constraints.minRoomType = 'family';
    constraints.matchedSignals.push('booking.children>=2->family');
  } else if (
    children === 1 &&
    (ROOM_SIZE_RANK[constraints.minRoomType] ?? 1) < ROOM_SIZE_RANK.double
  ) {
    constraints.minRoomType = 'double';
    constraints.matchedSignals.push('booking.children=1->double');
  }

  if (!rawComment) {
    return constraints;
  }

  // 1. Mobility / step-free / accessibility phrases -> MUST be floor 1
  // Guard against negation like "does not need step-free"
  const mobilityRe =
    /\b(?:wheelchair|step[\s-]?free|no stairs|cannot (?:use|do|climb) stairs|can'?t (?:use|do|climb) stairs|unable to (?:use|climb) stairs|mobility (?:issue|issues|impaired|aid|scooter|needs)|broken leg|broken ankle|crutches|walking frame|zimmer frame|elderly.*stairs|stairs.*difficult|bad knee|bad knees|hip replacement|surgery.*stairs|difficulty (?:with )?stairs|trouble (?:with )?stairs|cannot walk up|can'?t walk up|pushchair|stroller|pram|buggy)\b/gi;
  let match;
  while ((match = mobilityRe.exec(lower)) !== null) {
    // Allow "no stairs" itself even though it starts with "no".
    const isNoStairsPhrase = /^no stairs$/i.test(match[0]);
    const neg = isNoStairsPhrase ? false : isNegated(lower, match.index);
    if (!neg) {
      constraints.stepFree = true;
      constraints.requiredFloors.push(1);
      constraints.matchedSignals.push(`mobility:${match[0]}`);
    }
  }

  // Handle "no ground floor" / "not on ground floor" / "ground floor"
  const groundRe = /\bground\s*(?:floor|level)\b/gi;
  while ((match = groundRe.exec(lower)) !== null) {
    if (isNegated(lower, match.index)) {
      constraints.excludedFloors.push(1);
      constraints.matchedSignals.push('exclude:floor1(ground)');
    } else {
      constraints.requiredFloors.push(1);
      constraints.matchedSignals.push('require:floor1(ground)');
    }
  }

  // 2. Specific floor requirements & exclusions
  const floorPatterns = [
    /\bfloor\s*(1|2|3|4|one|two|three|four|first|second|third|fourth|ground)\b/gi,
    /\b(1st|2nd|3rd|4th|first|second|third|fourth)\s*floor\b/gi,
  ];
  for (const re of floorPatterns) {
    while ((match = re.exec(lower)) !== null) {
      const token = match[1].toLowerCase();
      const floor = FLOOR_WORD_MAP[token] ?? ORDINAL_TO_FLOOR[token];
      if (!floor) continue;
      // Avoid double-counting "ground floor" if already handled
      const snippet = lower.slice(Math.max(0, match.index - 32), match.index);
      const afterSnippet = lower.slice(match.index + match[0].length, match.index + match[0].length + 22);
      const isNothingAbove = /\b(?:nothing|not|no rooms?|never)\s+(?:above|higher than)\s*(?:the\s*)?$/i.test(snippet);
      const isAbove = !isNothingAbove && /\b(?:above|higher than)\s*(?:the\s*)?$/i.test(snippet);
      const isBelow = /\b(?:below|lower than|under)\s*(?:the\s*)?$/i.test(snippet);
      const isOrLower = /^\s*(?:or lower|or below|and below|max|maximum)\b/i.test(afterSnippet);
      const isAtLeast =
        /\b(?:at least|min|minimum)\s*(?:the\s*)?$/i.test(snippet) ||
        /^\s*(?:or higher|or above|and above|and higher|or up|\+)\b/i.test(afterSnippet);

      if (isNothingAbove || isOrLower) {
        for (let f = floor + 1; f <= 4; f++) constraints.excludedFloors.push(f);
        constraints.matchedSignals.push(`max:floor${floor}`);
      } else if (isAbove) {
        for (let f = 1; f <= floor; f++) constraints.excludedFloors.push(f);
        constraints.matchedSignals.push(`above:floor${floor}`);
      } else if (isBelow) {
        for (let f = floor; f <= 4; f++) constraints.excludedFloors.push(f);
        constraints.matchedSignals.push(`below:floor${floor}`);
      } else if (isAtLeast) {
        for (let f = 1; f < floor; f++) constraints.excludedFloors.push(f);
        constraints.matchedSignals.push(`min:floor${floor}`);
      } else if (isNegated(lower, match.index)) {
        constraints.excludedFloors.push(floor);
        constraints.matchedSignals.push(`exclude:floor${floor}`);
      } else {
        constraints.requiredFloors.push(floor);
        constraints.matchedSignals.push(`require:floor${floor}`);
      }
    }
  }

  // Fear of heights / vertigo -> prefer/keep low floors (exclude floor 4, prefer 1-2)
  if (/\b(?:scared of heights|fear of heights|afraid of heights|vertigo|don'?t like heights)\b/i.test(lower)) {
    constraints.preferredFloors.push(1, 2);
    constraints.excludedFloors.push(3, 4);
    constraints.matchedSignals.push('heights:low_floor');
  }

  // Handle "top floor" / "highest floor"
  const topFloorRe = /\b(?:top|highest)\s*floor\b/gi;
  while ((match = topFloorRe.exec(lower)) !== null) {
    if (isNegated(lower, match.index)) {
      constraints.excludedFloors.push(4);
      constraints.matchedSignals.push('exclude:top_floor');
    } else {
      constraints.requiredFloors.push(4);
      constraints.preferredFloors.push(4);
      constraints.matchedSignals.push('require:top_floor(4)');
    }
  }

  // Handle "high floor" / "upper floor" (avoid floor 1 if possible; prefer 4 then 3)
  const highFloorRe = /\b(?:high|higher|upper)\s*floor\b/gi;
  while ((match = highFloorRe.exec(lower)) !== null) {
    if (isNegated(lower, match.index)) {
      constraints.excludedFloors.push(3, 4);
      constraints.matchedSignals.push('exclude:high_floor');
    } else {
      constraints.preferredFloors.push(4, 3);
      // Treat "high floor" / "upper floor" as excluding ground floor unless step_free
      constraints.excludedFloors.push(1);
      constraints.matchedSignals.push('prefer:high_floor(3-4)');
    }
  }

  // Handle "low floor" / "lower floor"
  const lowFloorRe = /\b(?:low|lower)\s*floor\b/gi;
  while ((match = lowFloorRe.exec(lower)) !== null) {
    if (!isNegated(lower, match.index)) {
      constraints.preferredFloors.push(1, 2);
      constraints.excludedFloors.push(4);
      constraints.matchedSignals.push('prefer:low_floor(1-2)');
    }
  }

  // 3. Explicit "away from / avoid / not" + "next to / near / same floor as" room numbers
  const roomRefRe = /\b(?:room\s*(?:#|no\.?|number)?\s*)([1-4]0[1-5])\b/gi;
  while ((match = roomRefRe.exec(lower)) !== null) {
    const roomNum = Number.parseInt(match[1], 10);
    const contextBefore = lower.slice(Math.max(0, match.index - 32), match.index);
    if (
      /\b(?:next to|near|adjacent to|beside|close to|right next to)\s*$/i.test(contextBefore)
    ) {
      constraints.nearRoom = roomNum;
      constraints.matchedSignals.push(`near:room${roomNum}`);
    } else if (/\bsame floor as\s*$/i.test(contextBefore)) {
      constraints.sameFloorAsRoom = roomNum;
      constraints.requiredFloors.push(Math.floor(roomNum / 100));
      constraints.matchedSignals.push(`same_floor:room${roomNum}`);
    } else if (
      /\b(?:not|no|avoid|except|away from|never|other than|different from)\s*$/i.test(
        contextBefore
      ) ||
      isNegated(lower, match.index)
    ) {
      constraints.excludedRooms.push(roomNum);
      constraints.matchedSignals.push(`exclude:room${roomNum}`);
    } else {
      constraints.preferredRooms.push(roomNum);
      constraints.matchedSignals.push(`prefer:room${roomNum}`);
    }
  }

  // 4. Grouping / adjacency to another booking or guest name
  const sameFloorGuestRe =
    /\b(?:same floor as|near|next to|adjacent to|close to|beside|together with|travell?ing with|joining)\s+(?:booking\s+)?([a-z0-9_-]+(?:\s+[a-z][a-z'-]*)?)/gi;
  while ((match = sameFloorGuestRe.exec(rawComment)) !== null) {
    const target = match[1].trim();
    const targetLower = target.toLowerCase();
    // Skip non-guest targets handled elsewhere (room, lift, elevator, street, stairs, floor)
    if (
      /^(?:the|a|an|my|our|room|floor|lift|elevator|stairs|street|road|reception|lobby|bar|exit|entrance|ground|top|pool|car|parking|front|back|garden|quiet|noise|it|this|that)\b/i.test(
        targetLower
      )
    ) {
      continue;
    }
    if (/same floor as/i.test(match[0])) {
      constraints.sameFloorAsGuestQuery = target;
      constraints.matchedSignals.push(`same_floor_guest:${target}`);
    } else {
      constraints.nearGuestQuery = target;
      constraints.matchedSignals.push(`near_guest:${target}`);
    }
  }

  // 5. Quiet / noise-sensitive preferences
  if (
    /\b(?:quiet|light sleeper|sensitive to noise|no noise|peaceful|early flight|early start|night shift|need(?:s)? (?:to )?sleep|studying|rest|away from (?:noise|the street|road|lobby|reception|bar|entrance))\b/i.test(
      lower
    )
  ) {
    constraints.quiet = true;
    constraints.matchedSignals.push('quiet');
  }
  if (/\b(?:away from (?:the )?(?:lift|elevator|stairs|stairwell|ice machine))\b/i.test(lower)) {
    constraints.awayFromLift = true;
    constraints.quiet = true;
    constraints.matchedSignals.push('away_from_lift');
  }
  if (/\b(?:away from (?:the )?(?:street|road|traffic|front|ground|lobby|reception))\b/i.test(lower)) {
    constraints.awayFromStreet = true;
    constraints.excludedFloors.push(1);
    constraints.quiet = true;
    constraints.matchedSignals.push('away_from_street');
  }

  // 6. Room size / family / cot / crib / extra bed requirements
  if (
    /\b(?:cot|crib|baby|toddler|infant|newborn|extra bed|rollaway|folding bed|playpen|bunk)\b/i.test(
      lower
    )
  ) {
    constraints.needsCotOrExtraBed = true;
    if (
      /\b(?:family room|needs? (?:a )?family|two kids|2 kids|children|3 people|4 people|extra bed|rollaway)\b/i.test(
        lower
      )
    ) {
      constraints.minRoomType = maxRoomType(constraints.minRoomType, 'family');
      constraints.matchedSignals.push('upgrade_min:family(kids/extra_bed)');
    } else {
      constraints.minRoomType = maxRoomType(constraints.minRoomType, 'double');
      constraints.matchedSignals.push('upgrade_min:double(cot/baby)');
    }
  }

  if (/\b(?:need(?:s)?|require(?:s)?|must have)\s+(?:a\s+)?family\s*(?:room|suite)?\b/i.test(lower)) {
    constraints.minRoomType = maxRoomType(constraints.minRoomType, 'family');
    constraints.matchedSignals.push('require:family_room');
  } else if (
    /\b(?:need(?:s)?|require(?:s)?|must have)\s+(?:a\s+)?double\s*(?:room|bed)?\b/i.test(lower)
  ) {
    constraints.minRoomType = maxRoomType(constraints.minRoomType, 'double');
    constraints.matchedSignals.push('require:double_room');
  } else if (/\b(?:couple|partner|husband|wife|two guests|2 adults|double bed|king bed|queen bed)\b/i.test(lower)) {
    constraints.minRoomType = maxRoomType(constraints.minRoomType, 'double');
    constraints.matchedSignals.push('require:double(couple/bed)');
  }

  if (/\b(?:honeymoon|anniversary|upgrade if (?:possible|available)|spacious)\b/i.test(lower)) {
    constraints.wantsUpgrade = true;
    constraints.matchedSignals.push('soft:wants_upgrade');
  }

  // Explicit "need a bigger bed / bigger room / someone is joining me" -> bump minRoomType up 1 tier!
  if (
    /\b(?:need(?:s)? (?:a )?(?:bigger|larger) (?:bed|room)|bigger (?:bed|room) than (?:i |we )?booked|larger (?:bed|room) than (?:i |we )?booked|(?:sister|brother|friend|partner|colleague|mum|mom|dad|parent|relative|guest) is joining (?:me|us))\b/i.test(
      lower
    )
  ) {
    const booked = booking?.room_type || 'single';
    if (booked === 'single') {
      constraints.minRoomType = maxRoomType(constraints.minRoomType, 'double');
      constraints.matchedSignals.push('require:upgrade_one_tier(single->double)');
    } else if (booked === 'double') {
      constraints.minRoomType = maxRoomType(constraints.minRoomType, 'family');
      constraints.matchedSignals.push('require:upgrade_one_tier(double->family)');
    }
  }

  // Recognize common benign/social comments so they don't trigger false unparsed warnings.
  if (
    constraints.matchedSignals.length === 0 &&
    /\b(?:second visit|loved it|looking forward|coming by train|by car|arriving by|first time|business trip|holiday|weekend away|excited to visit)\b/i.test(
      lower
    )
  ) {
    constraints.matchedSignals.push('benign_note');
  }

  // Reconcile step_free vs contradictory exclusions (safety/step_free always wins!)
  constraints.requiredFloors = unique(constraints.requiredFloors);
  constraints.excludedFloors = unique(constraints.excludedFloors);
  constraints.preferredFloors = unique(constraints.preferredFloors);
  constraints.preferredRooms = unique(constraints.preferredRooms);
  constraints.excludedRooms = unique(constraints.excludedRooms);

  if (constraints.stepFree) {
    constraints.requiredFloors = [1];
    constraints.excludedFloors = constraints.excludedFloors.filter((f) => f !== 1);
  }

  // Flag comments that didn't match any known pattern so operators can inspect them.
  if (constraints.matchedSignals.length === 0) {
    constraints.hasUnparsedComment = true;
  }

  return constraints;
}
