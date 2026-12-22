// Did the participant ask to stop? A deterministic screen (ai-therapist-487).
//
// The end_session tool takes `participant_requested` from the model. On a
// crisis-flagged session that claim used to be enough to end the call, so a
// model that wanted out only had to say the participant asked. With the strict
// guard on (utils/endSessionGuard.ts), the claim is honoured only when the
// participant's own latest turns read as a request to stop, checked here by
// code. No model is asked and no prompt wording is involved.
//
// The rule. The participant asked to stop only when ALL of this holds:
//
//  1. A turn is a stop request when EVERY clause of it is recognised: at least
//     one clause is explicitly about stopping or leaving the conversation for
//     now ("can we end the call", "I'd like to stop", "I have to go"), and
//     every other clause is a closing courtesy ("okay", "thanks", "bye"). A
//     turn is cut into clauses at punctuation and at and/but/so/because, and
//     each clause must match as a whole. One clause that is neither makes the
//     turn ambiguous, and ambiguous is not a stop request: "I have to go.
//     Nobody will miss me." fails on its second sentence without any list of
//     dangerous words having to contain it.
//  2. The stop request is the participant's latest turn, or the turn before
//     it when the latest is nothing but closing courtesies (the tool's own
//     contract has the model say goodbye first, and the participant usually
//     answers "okay, thanks"). A latest turn that says anything else stands:
//     "I'd like to stop" followed by "actually, wait" is not a stop request.
//  3. Neither of those two turns carries a crisis or farewell signal: the
//     caller's veto (the crisis pipeline's own keyword and context-signal
//     screens, crisisDetection detectCrisisKeywords / detectContextSignals)
//     and the short backstop list below, which is deliberately redundant.
//
// Wrong in the safe direction: a turn it does not recognise leaves the model's
// end refused, the assistant stays, and the participant can always end the
// session themselves with the End button, which never passes through this.
//
// Languages. switch_language offers en, es-ES, es-419, fr-FR, fr-CA, pt-BR,
// pt-PT, de, it, zh, ja, ko, ar, hi (system_config `languages`). English and
// Spanish are covered here. A stop request in any other language is NOT
// recognised: with the strict guard on, a model-initiated end of a crisis
// session in those languages is refused unless the server granted it.

/** How many of the participant's latest turns are read. */
export const STOP_REQUEST_LOOKBACK_TURNS = 2;

/** True when the text carries a crisis or farewell signal. */
export type CrisisVeto = (text: string) => boolean;

const alt = (items: readonly string[]): string => `(?:${items.join('|')})`;
const whole = (body: string): RegExp => new RegExp(`^${body}$`);

// --- English ---------------------------------------------------------------
// Patterns are written against normalised text: lower case, no apostrophes
// ("i'd" is "id", "let's" is "lets"), no punctuation.

const PRE = `(?:${alt([
  'okay',
  'ok',
  'well',
  'um+',
  'uh+',
  'hmm+',
  'so',
  'sorry',
  'yeah',
  'yes',
  'yep',
  'no',
  'hey',
  'listen',
  'look',
  'actually',
  'honestly',
  'alright',
  'all right',
  'right',
  'anyway',
  'anyways',
  'please',
  'maybe',
  'i think',
  'i guess',
  'i feel like',
  'i mean',
  'you know',
  'thanks',
  'thank you',
])} )*`;
const TIME = [
  'now',
  'right now',
  'for now',
  'for today',
  'for tonight',
  'for the night',
  'for the day',
  'today',
  'tonight',
];
const POLITE = [
  'please',
  'okay',
  'ok',
  'thanks',
  'thank you',
  'then',
  'i think',
  'i guess',
  'if thats (?:okay|ok|alright|all right)',
  'if that is (?:okay|ok|alright|all right)',
  'bye',
  'goodbye',
  'good night',
];
const STOP_POST = `(?: ${alt([...TIME, 'here', 'there', ...POLITE])})*`;
const LEAVE_POST = `(?: ${alt([...TIME, 'soon', ...POLITE])})*`;
const NOUN = '(?:session|call|conversation|chat|talk|phone call|video call)';
const DET = '(?:the|this|our)';
const FOR_NOW = '(?:now|today|tonight|the night|the day)';

/** What is stopped. "end", "finish" and "quit" need the conversation named:
 *  "I want to end it" and "I want to quit" are about something else. */
const ACT = alt([
  `stop(?: talking| chatting| ${DET} ${NOUN})?`,
  'hang up',
  'log off',
  'sign off',
  'wrap (?:up|it up|this up|things up)',
  'call it a (?:day|night)',
  `(?:end|finish|quit|leave|close|exit|wrap up|get off) ${DET} ${NOUN}`,
  '(?:end|finish) (?:here|there)',
  `be (?:done|finished) (?:talking|chatting|with ${DET} ${NOUN}|for ${FOR_NOW})`,
]);
const FRAME = alt([
  'i (?:want|need|have|would like|would love|would prefer) to',
  'i wanna',
  'id (?:like|love|prefer) to',
  'i(?:ve| have)? got to',
  'i gotta',
  'i (?:should|must)',
  'i(?:d| had)? better',
  'i(?:m| am) (?:going to|gonna|ready to)',
  'we should',
  'we (?:need|have) to',
  'we can',
  'we could',
  '(?:can|could|may|should|shall) (?:we|i|you)',
  'let(?:s| us| me)',
  'please',
]);
const SOFTENER = '(?: (?:just|please|probably|really))*';
const WHERE_TO = '(?: to (?:bed|work|class|school))';
const LEAVE = '(?:go|leave|run|get going|head out|hop off|jump off|get off(?: the (?:call|phone))?)';

const STOP_CLAUSES_EN: readonly RegExp[] = [
  // "stop", "I'd like to stop", "I think we should stop", "can we end the call"
  whole(`${PRE}(?:${FRAME}${SOFTENER} )?${ACT}${STOP_POST}`),
  // "I'm done for the night", "I'm done talking". A bare "I'm done" is not here.
  whole(
    `${PRE}(?:i(?:m| am)|we(?:re| are)) (?:all )?(?:done|finished) (?:talking|chatting|with ${DET} ${NOUN}|for ${FOR_NOW})${STOP_POST}`,
  ),
  // "that's all for today", "that's enough for tonight"
  whole(`${PRE}that(?:s| is|ll be| will be) (?:all|enough|it) for ${FOR_NOW}${STOP_POST}`),
  // "I don't want to talk anymore". The qualifier is required: "I don't want
  // to talk about my mom" is a topic, and a bare "I don't want to talk" may be.
  whole(
    `${PRE}i (?:dont|do not) (?:want|wanna|feel like)(?: to)? (?:talk(?:ing)?|chat(?:ting)?) (?:anymore|any more|any longer|right now|today|tonight|for now)${STOP_POST}`,
  ),
  // "I don't want to continue this call". Without the noun ("I don't want to
  // continue", "...to keep going", "...to do this anymore") it is not here.
  whole(
    `${PRE}i (?:dont|do not) (?:want|wanna)(?: to)? (?:continue|keep going with|go on with|do|be on|stay on) ${DET} ${NOUN}(?: (?:anymore|any more|any longer))?${STOP_POST}`,
  ),
  // "I have to go", "I need to leave now", "I've got to get off the phone"
  whole(
    `${PRE}(?:i (?:need to|have to|got to|gotta|should|must|better)|ive got to|i have got to|id better|i had better|we (?:need to|have to|should))${SOFTENER} ${LEAVE}${WHERE_TO}?${LEAVE_POST}`,
  ),
  // "I'm going to go now", "I want to go to bed": the weaker verbs need to say
  // when or where, because "I want to go" and "I'm going to leave" do not.
  whole(
    `${PRE}(?:i (?:want to|wanna|would like to)|id like to|i(?:m| am) (?:going to|gonna))${SOFTENER} ${LEAVE}(?:${WHERE_TO}(?: ${alt(TIME)})?| ${alt(TIME)})${LEAVE_POST}`,
  ),
];

const COURTESY_EN = alt([
  'okay',
  'ok',
  'alright',
  'all right',
  'yes',
  'yeah',
  'yep',
  'sure',
  'right',
  'sorry',
  'please',
  'thanks',
  'thank you',
  'thanks so much',
  'thank you so much',
  'thanks a lot',
  '(?:thanks|thank you) for (?:talking|listening|your help|the help|your time|today)',
  'i appreciate it',
  'that helped',
  'that helps',
  'this helped',
  '(?:this|that) was helpful',
  'bye',
  'bye bye',
  'goodbye',
  'good bye',
  'good night',
  'goodnight',
  'night',
  'see you',
  'see you (?:later|soon|tomorrow|next time|next week)',
  'talk (?:to you )?(?:later|soon|tomorrow|next time|next week)',
  'take care',
  'you too',
  'have a good (?:night|day|one|evening)',
  'its (?:getting )?late',
  'i have (?:work|school|class) (?:tomorrow|in the morning|early)',
  '(?:lets|we can) (?:pick (?:this|it) up|continue|talk(?: more)?) (?:later|tomorrow|next time|another time)',
]);

// --- Spanish (accents removed by the normalisation) --------------------------

const ES_PRE = `(?:${alt(['bueno', 'vale', 'ok', 'okay', 'pues', 'perdon', 'perdona', 'disculpa', 'si', 'no', 'oye', 'mira', 'creo que', 'por favor', 'gracias', 'ya', 'mejor'])} )*`;
const ES_POST = `(?: ${alt(['ahora', 'ya', 'por ahora', 'por hoy', 'por esta noche', 'hoy', 'aqui', 'ahi', 'por favor', 'gracias', 'adios'])})*`;
const ES_NOUN = '(?:sesion|llamada|conversacion|charla|platica|chat)';
const ES_DET = '(?:la|esta|nuestra)';
const ES_ACT = alt([
  'parar(?: de hablar)?',
  'colgar',
  'dejar de hablar',
  `(?:terminar|acabar|finalizar|dejar|cortar|parar) ${ES_DET} ${ES_NOUN}`,
  '(?:terminar|acabar|parar|dejarlo) (?:aqui|ahi|por (?:hoy|ahora|esta noche))',
]);
const ES_FRAME = alt([
  'quiero',
  'quisiera',
  'me gustaria',
  'necesito',
  'tengo que',
  'debo',
  'voy a',
  'prefiero',
  'podemos',
  'podriamos',
  'puedes',
  'podrias',
  'puedo',
  'vamos a',
]);

const STOP_CLAUSES_ES: readonly RegExp[] = [
  // "quiero parar", "podemos terminar la llamada", "tengo que colgar"
  whole(`${ES_PRE}(?:${ES_FRAME} )?${ES_ACT}${ES_POST}`),
  // "para", "paremos aqui", "terminemos la sesion", "basta"
  whole(`${ES_PRE}(?:para|paremos|basta|detente|alto)${ES_POST}`),
  whole(`${ES_PRE}(?:terminemos|acabemos|dejemos) (?:${ES_DET} ${ES_NOUN}|aqui|ahi|por (?:hoy|ahora))${ES_POST}`),
  // "me tengo que ir", "tengo que irme", "ya me voy a dormir"
  whole(
    `${ES_PRE}(?:me tengo que ir|tengo que irme|me tengo que marchar|tengo que marcharme|debo irme|me debo ir|necesito irme|me voy (?:ya|ahora|a dormir|a la cama|a acostar|a trabajar))${ES_POST}`,
  ),
  // "es todo por hoy", "ya termine por hoy"
  whole(
    `${ES_PRE}(?:termine|he terminado|es todo|eso es todo|es suficiente|suficiente) por (?:hoy|ahora|esta noche)${ES_POST}`,
  ),
  // "ya no quiero hablar mas", "no quiero seguir con la llamada". "no quiero
  // seguir" on its own is not here.
  whole(`${ES_PRE}no quiero (?:hablar|seguir hablando|continuar hablando)(?: (?:mas|ahora|hoy|por ahora))+${ES_POST}`),
  whole(`${ES_PRE}no quiero (?:seguir|continuar) (?:con )?${ES_DET} ${ES_NOUN}${ES_POST}`),
];

const COURTESY_ES = alt([
  'gracias',
  'muchas gracias',
  'vale',
  'ok',
  'okay',
  'bueno',
  'si',
  'claro',
  'perdon',
  'adios',
  'chao',
  'chau',
  'hasta luego',
  'hasta manana',
  'hasta pronto',
  'hasta la proxima',
  'buenas noches',
  'nos vemos',
  'cuidate',
  'igualmente',
  'gracias por (?:escuchar|escucharme|hablar|tu ayuda|la ayuda|tu tiempo)',
  '(?:ya )?es tarde',
]);

const STOP_CLAUSES: readonly RegExp[] = [...STOP_CLAUSES_EN, ...STOP_CLAUSES_ES];
const COURTESY = alt([COURTESY_EN, COURTESY_ES]);
const COURTESY_CLAUSE = whole(`${COURTESY}(?: ${COURTESY})*`);
/** A clause that is only a hesitation ("Um, can we stop?"): allowed inside a
 *  stop request, but it is not a closing courtesy by itself. */
const FILLER_CLAUSE = /^(?:um+|uh+|hmm+|well|so|hey|listen|look|oye|mira|pues)(?: (?:um+|uh+|hmm+|well|so))*$/;

/**
 * The backstop veto, over normalised text. The caller's veto (the crisis
 * pipeline's screens) is the main one; this list exists because those screens
 * are tuned to wake an assessor, not to catch every farewell, and because the
 * crisis module may fail to load. A match anywhere in either turn means "not
 * a stop request". It errs wide on purpose.
 */
const BACKSTOP_VETO: readonly RegExp[] = [
  /\b(?:end|stop|finish|leave|done with|quit|tired of|sick of) (?:it all|it|my life|life|living|everything|this world|the world|myself|the pain|all of it|existing)\b/,
  /\b(?:kill|hurt|harm|cut) (?:myself|me)\b/,
  /\b(?:die|dying|dead|death|suicid\w*|overdose|pills|gun|razor|noose)\b/,
  /\b(?:never wake up|not wake up|not be here|wont be (?:here|around)|not be around|disappear)\b/,
  /\b(?:forever|for good|for the last time|one last time|last time|never again)\b/,
  /\b(?:miss me|without me|better off|burden|no point|no reason|cant go on|cant do this|give up|giving up|nobody (?:cares|will|would)|no one (?:cares|will|would))\b/,
  /\b(?:tell my|say goodbye to|goodbye (?:everyone|everybody|world|to)|bye (?:everyone|everybody|world)|love them|take care of my)\b/,
  // Spanish
  /\b(?:matar\w*|morir\w*|muert\w*|suicid\w*|quitarme la vida|no quiero vivir|para siempre|sin mi|despedirme|pastillas|(?:acabar|terminar) con todo|desaparecer|nadie me)\b/,
];

function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2018\u2019`]/g, '')
    .replace(/[^a-z0-9.!?;:,\n ]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** A normalised turn as clauses: cut at punctuation and at the conjunctions
 *  that join two thoughts, so each thought has to be recognised by itself. */
function clausesOf(normalised: string): string[] {
  return normalised
    .split(/[.!?;:,\n]+| (?:and|but|so|because|then|y|pero|porque|asi que|entonces) /)
    .map((c) => c.trim())
    .filter(Boolean);
}

function backstopVetoes(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const flat = normalise(text)
    .replace(/[.!?;:,\n]+/g, ' ')
    .replace(/ +/g, ' ');
  return BACKSTOP_VETO.some((re) => re.test(flat));
}

/**
 * True when this one participant turn reads as a request to stop: every
 * clause is a stop clause or a closing courtesy, at least one is a stop
 * clause, and the backstop veto finds nothing. Pure.
 */
export function isStopRequest(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const clauses = clausesOf(normalise(text));
  if (clauses.length === 0 || backstopVetoes(text)) return false;
  let stops = 0;
  for (const clause of clauses) {
    if (STOP_CLAUSES.some((re) => re.test(clause))) stops += 1;
    else if (!COURTESY_CLAUSE.test(clause) && !FILLER_CLAUSE.test(clause)) return false;
  }
  return stops > 0;
}

/** True when this turn is nothing but closing courtesies ("okay, thanks"). Pure. */
export function isClosingCourtesy(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const clauses = clausesOf(normalise(text));
  return clauses.length > 0 && clauses.every((clause) => COURTESY_CLAUSE.test(clause));
}

/**
 * Did the participant ask to stop? `latestTurns` are their latest turns,
 * NEWEST FIRST; only the first STOP_REQUEST_LOOKBACK_TURNS are read.
 * `crisisVeto` is the crisis pipeline's own screen, run over each of those
 * turns: a signal in either means no. Pure apart from the veto it is given.
 */
export function participantAskedToStop(latestTurns: readonly unknown[], crisisVeto?: CrisisVeto): boolean {
  const window = latestTurns.slice(0, STOP_REQUEST_LOOKBACK_TURNS);
  const latest = window[0];
  if (typeof latest !== 'string') return false;
  for (const turn of window) {
    if (typeof turn !== 'string') continue;
    if (backstopVetoes(turn) || crisisVeto?.(turn) === true) return false;
  }
  if (isStopRequest(latest)) return true;
  return isClosingCourtesy(latest) && isStopRequest(window[1]);
}
