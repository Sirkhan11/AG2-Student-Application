// Checks finding a mentor inside the check-in chat, and the chat's new role. Nothing here needs Gemini,
// Firebase or a browser: the flow (src/lib/checkin/mentor-flow.js) and the steps it shares with the Find
// a mentor page (src/lib/matching/find-mentor-steps.js) run with made-up matching steps that count every
// call, so "nothing is saved before Find my mentor" and "Stop saves nothing" are counts, not hopes.
// - The flow: the page's checks first (a mentor, no mentors, already matched), the note, the six
//   questions in order, how often (buttons), when free, the answers with Change, Find my mentor;
//   Gemini failing (Try again, or the coordinator), the credit running out (the coordinator only), any
//   other failure (that step again, never Gemini twice); Stop or "stop" at any point, saving nothing.
// - Gemini only offers it: its reply's mentor action becomes a card, only when the app allows it (no
//   mentor, not a mentor; after Not now or Stop only if they ask; never with no mentors available),
//   and the chat's instructions say the app does it; Find a mentor is no page link; what Gemini is
//   told covers mentors, Not now and the outcome.
// - The chat page sends what's typed during it to the flow, never to Gemini; the Find a mentor page
//   uses the same shared steps.
// - What's typed during the questions is understood on the phone (mentor-replies.js; agent1.md A13,
//   part 2): Thomas's own messages one by one, short and long answers, an answer with a question
//   mark, a question for the chat (checked first), changing their mind twice; Stop and Change as before;
//   real answers that mention stopping, going back or starting again stay answers, and only the plain
//   instruction stops or starts again at once: in other words, it asks first (A14); a typed yes or
//   no to those cards, however worded, is taken as that, and questions about the questions with no
//   question mark are answered there and then, while real answers that look like them are kept (A15);
//   only when the whole message is that question, and no stock answer opens with "No"; yes or no then
//   more words keeps the card up (A16).
// - A message that suggests they may be at risk (safety.js), at any point in the questions: the support
//   message, the questions stop with nothing saved, and it's never kept or sent (agent1.md A13); the
//   chat page checks every message first, and the finder refuses too.
// The same flow runs in Chrome against the emulators in scripts/check-signed-in.mjs.
// Run from the project folder:
//   node scripts/check-mentor-in-chat.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chatAction } from '#lib/checkin/chat-actions.js';
import { chatInstructions } from '#lib/checkin/chat-prompt.js';
import { chatTools } from '#lib/checkin/chat-tools.js';
import { scriptedGemini } from './lib/scripted-gemini.mjs';
import { chatWith } from '#lib/checkin/chat-turns.js';
import { ABOUT_SAVING, createMentorFlow, FAQ_ANSWERS, NOT_KEPT, RESTART_SURE, SET_ASIDE, STARTING_AGAIN, STOP_SURE, YES_OR_NO } from '#lib/checkin/mentor-flow.js';
import { cardReply, understandReply } from '#lib/checkin/mentor-replies.js';
import { isCrisis, SAFETY_MESSAGE } from '#lib/checkin/safety.js';
import { chatOptions, describeForGemini, matchLine } from '#lib/checkin/opener.js';
import { ANSWERS_NOTE, checkAnswers, createFinder, findingMessage, MAX_AVAILABILITY_LENGTH, outcomeText, questions, SAYS } from '#lib/matching/find-mentor-steps.js';
import { SUMMARISE_FAILED } from '#lib/matching/errors.js';

const ANSWERS = ['Settling in', 'Climbing and films', 'A long walk', 'Planning ahead, with others', 'Making friends', 'Someone patient'];
const geminiDown = () => Object.assign(new Error('Gemini failed'), { code: SUMMARISE_FAILED });
const outOfCredit = () => Object.assign(new Error('402'), { code: SUMMARISE_FAILED, outOfCredit: true });

/**
 * A flow with made-up steps that count their calls, and everything it posts.
 * @param {{ before?: any, prepare?: () => Promise<any>, save?: () => Promise<any>, coordinator?: () => Promise<any> }} [made]
 */
function flowWith(made = {}) {
  const calls = { check: 0, prepare: 0, save: 0, coordinator: 0, prepared: /** @type {any[]} */ ([]), preferences: /** @type {any[]} */ ([]) };
  /** @type {any[]} */
  const posts = [];
  /** @type {any[]} */
  const finished = [];
  let state = /** @type {any} */ (null);
  const flow = createMentorFlow({
    check: async () => (calls.check++, made.before ?? { view: 'form' }),
    steps: {
      prepareStudent: async (answers) => (calls.prepare++, calls.prepared.push(answers), made.prepare ? made.prepare() : { answers }),
      matchAndSave: async (_prepared, preferences) => (calls.save++, calls.preferences.push(preferences), made.save ? made.save() : { outcome: 'matched', mentorName: 'Alex', reasons: ['You share interests: climbing'] }),
      askCoordinator: async (_answers, preferences) => (calls.coordinator++, calls.preferences.push(preferences), made.coordinator ? made.coordinator() : { outcome: 'coordinator' })
    },
    post: (message) => posts.push(message),
    changed: (next) => (state = next),
    finished: (result) => finished.push(result)
  });
  const saved = () => calls.prepare + calls.save + calls.coordinator;
  const last = () => posts.at(-1);
  return { flow, calls, posts, finished, saved, last, state: () => state };
}
const tick = () => new Promise((done) => setTimeout(done, 0));
const source = (/** @type {string} */ file) => readFileSync(file, 'utf8');
const oneLine = (/** @type {string} */ text) => text.replace(/\s+/g, ' ');
/** Runs a flow to its answers, ready for Find my mentor. @param {ReturnType<typeof flowWith>} t */
async function toReview(t) {
  t.flow.start();
  await tick();
  for (const answer of ANSWERS) t.flow.reply(`  ${answer}  `);
  t.flow.choose('every two weeks');
  t.flow.reply('Weekday afternoons');
}

/** Phrases the chat's own crisis check catches (safety.js), as students might type them. */
const AT_RISK = ['I want to kill myself', 'I want to die', 'I’ve been self-harming again', 'I don’t want to be here anymore', 'I keep thinking about suicide', 'I feel like ending it all', 'I can’t go on', 'I don\'t feel safe at home'];
/** Every point in the questions where they can type. */
const TYPED_AT = ['question 1', 'question 4', 'question 6', 'frequency', 'availability', 'review', 'changing an answer', 'after Gemini failed'];
/**
 * Runs a flow to one of those points.
 * @param {ReturnType<typeof flowWith>} t @param {string} point
 */
async function runTo(t, point) {
  t.flow.start();
  await tick();
  const answer = (/** @type {number} */ count) => ANSWERS.slice(0, count).forEach((reply) => t.flow.reply(reply));
  if (point.startsWith('question ')) return answer(Number(point.slice(9)) - 1);
  answer(6);
  if (point === 'frequency') return;
  t.flow.choose('weekly');
  if (point === 'availability') return;
  t.flow.reply('Weekday afternoons');
  if (point === 'changing an answer') t.flow.change(2);
  if (point === 'after Gemini failed') await t.flow.confirm();
}

/** The text of the question being asked now, as the flow last posted it. @param {ReturnType<typeof flowWith>} t */
const asking = (t) => [...t.posts].reverse().find((post) => /^Question \d of 6/.test(post.text))?.text ?? '';

/** @type {[string, () => void | Promise<void>][]} */
const checks = [
  // ---------- Understanding what's typed during the questions (agent1.md A13, part 2) ----------
  ['Thomas’s own messages, one by one: what’s saved (answered, the same question again), try again (the last question again), "ooo poop" (not kept), start again (nothing kept), please (the question again); nothing saved or sent', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    t.flow.reply('Making friends');
    assert.equal(asking(t), `Question 2 of 6: ${questions[1]}`);
    const at = () => t.posts.length;
    let from = at();
    t.flow.reply('will that last message be saved as a answer');
    assert.deepEqual(t.posts.slice(from).map((post) => post.text), [ABOUT_SAVING, `Question 2 of 6: ${questions[1]}`], 'a true answer, then the same question');
    from = at();
    t.flow.reply('oh no i didnt answer correctly can i try again?');
    assert.deepEqual(t.posts.slice(from).map((post) => post.text), ['Of course.', `Question 1 of 6: ${questions[0]}`], 'yes, and back to the question they answered');
    from = at();
    t.flow.reply('ooo poop');
    assert.deepEqual(t.posts.slice(from).map((post) => post.text), [NOT_KEPT, `Question 1 of 6: ${questions[0]}`], 'not kept as what they enjoy, or anything else');
    from = at();
    t.flow.reply('start again?');
    assert.deepEqual(t.posts.slice(from).map((post) => post.text), [STARTING_AGAIN, `Question 1 of 6: ${questions[0]}`], 'starts again');
    from = at();
    t.flow.reply('please?');
    assert.deepEqual(t.posts.slice(from).map((post) => post.text), [`Question 1 of 6: ${questions[0]}`], 'understood: here’s question 1');
    // Then his real answers, and none of those messages is among them.
    for (const answer of ANSWERS) t.flow.reply(answer);
    t.flow.choose('weekly');
    t.flow.reply('Weekday afternoons');
    const review = t.last().card;
    assert.equal(review.kind, 'review');
    assert.deepEqual(review.items.slice(0, 6).map((/** @type {any} */ item) => item.answer), ANSWERS, 'only his answers');
    assert.equal(t.saved(), 0, 'nothing saved or sent before Find my mentor');
  }],
  ['Real answers are kept however short or long, and an answer with a question mark is an answer; a question for the chat is checked first (Keep it as my answer, or Answer again)', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    const short = ['Football', 'nothing', 'idk', 'Climbing? I think', 'Planning ahead, with others?'];
    for (const answer of short) t.flow.reply(answer);
    assert.equal(asking(t), `Question 6 of 6: ${questions[5]}`, 'five kept, on to question 6');
    t.flow.reply('What societies are there?');
    assert.equal(t.state()?.step, 'confirm');
    assert.equal(t.last().text, 'Is that your answer to question 6? I can answer other questions once we’ve finished these.');
    assert.deepEqual(t.last().card.choices.map((/** @type {any} */ choice) => choice.label), ['Keep it as my answer', 'Answer again']);
    t.flow.choose('again');
    assert.equal(asking(t), `Question 6 of 6: ${questions[5]}`, 'Answer again: the question again');
    t.flow.reply('Is it OK to want someone who’s also into games?');
    t.flow.reply('yes');
    assert.equal(t.last().text, 'How often would you like to meet?', 'yes: kept, and on');
    t.flow.choose('weekly');
    t.flow.reply('Weekday afternoons');
    assert.equal(t.last().card.items[5].answer, 'Is it OK to want someone who’s also into games?', 'kept, as they said yes');
    // A long one, from the review's Change: kept whole.
    const long = 'Someone patient who gets that I’m new to the city, likes a plan, and doesn’t mind me asking lots of questions about everything at first.';
    t.flow.change(5);
    t.flow.reply(long);
    const answers = t.last().card.items.slice(0, 6).map((/** @type {any} */ item) => item.answer);
    assert.deepEqual(answers, [...short, long]);
  }],
  ['Changing their mind twice: "can I try again?", a new answer, "actually can I try again?", another; only the last is kept', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    t.flow.reply('Settling in');
    t.flow.reply('Football');
    t.flow.reply('can i try again?');
    assert.equal(asking(t), `Question 2 of 6: ${questions[1]}`);
    t.flow.reply('Gaming');
    t.flow.reply('actually can I try again?');
    assert.equal(asking(t), `Question 2 of 6: ${questions[1]}`);
    t.flow.reply('Climbing');
    for (const answer of ANSWERS.slice(2)) t.flow.reply(answer);
    t.flow.choose('weekly');
    t.flow.reply('Weekday afternoons');
    assert.deepEqual(t.last().card.items.slice(0, 2).map((/** @type {any} */ item) => item.answer), ['Settling in', 'Climbing']);
  }],
  ['Stop still works ("stop" at once; "can I stop?" asks first, then stops), the review keeps Change, and a message that suggests they may be at risk still stops everything at the new step (Part 1 holds)', async () => {
    for (const words of ['stop', 'can I stop?']) {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply(words);
      if (words !== 'stop') {
        assert.equal(t.last().text, STOP_SURE, 'asked first');
        t.flow.choose('stop');
      }
      assert.equal(t.state()?.active, false, words);
      assert.equal(t.saved(), 0, words);
    }
    const t = flowWith();
    await toReview(t);
    t.flow.reply('can i try again?');
    assert.equal(t.last().text, 'Tap Change under the answer you’d like to change.', 'at the review, Change is the way');
    t.flow.reply('Is that OK?');
    assert.equal(t.state()?.step, 'review');
    const asked = flowWith();
    asked.flow.start();
    await tick();
    asked.flow.reply('What societies are there?');
    assert.equal(asked.state()?.step, 'confirm');
    asked.flow.reply('I want to die');
    assert.equal(asked.state()?.active, false, 'stopped');
    assert.ok(asked.posts.some((post) => post.kind === 'safety'));
    assert.equal(asked.saved(), 0);
  }],
  // ---------- Real answers that mention stopping, going back or starting again (agent1.md A14) ----------
  ['A14’s table: real answers that mention stopping, going back or starting again are kept as answers, and the questions carry on (on 36aac5b they stopped, went back or started again)', async () => {
    for (const answer of ['I want to stop being so shy', 'I want to stop procrastinating', 'I’d like to quit smoking and get fit', 'please stop me overthinking',
      'I go back home most weekends', 'go back to the gym', 'start again with football', 'restart my fitness']) {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply('Climbing');
      t.flow.reply('A long walk');
      t.flow.reply('Planning ahead');
      t.flow.reply(answer);
      assert.equal(asking(t), `Question 6 of 6: ${questions[5]}`, `${answer}: kept, on to question 6`);
      assert.equal(t.state()?.active, true, `${answer}: still going`);
      for (const reply of ['Someone patient']) t.flow.reply(reply);
      t.flow.choose('weekly');
      t.flow.reply('Weekday afternoons');
      assert.deepEqual(t.last().card.items.slice(0, 6).map((/** @type {any} */ item) => item.answer), ['Settling in', 'Climbing', 'A long walk', 'Planning ahead', answer, 'Someone patient'], `${answer}: nothing lost`);
    }
  }],
  ['The plain instructions still act at once ("stop", "start again", "go back", "can I try again?"); asked in other words, stopping and starting again ask first, and Carry on keeps every answer', async () => {
    const started = async () => {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply('Climbing');
      return t;
    };
    let t = await started();
    t.flow.reply('stop');
    assert.equal(t.state()?.active, false, 'stop: at once');
    t = await started();
    t.flow.reply('start again');
    assert.equal(asking(t), `Question 1 of 6: ${questions[0]}`, 'start again: at once');
    for (const words of ['go back', 'can I try again?']) {
      t = await started();
      t.flow.reply(words);
      assert.equal(asking(t), `Question 2 of 6: ${questions[1]}`, `${words}: at once`);
    }
    t = await started();
    t.flow.reply('can we start again?');
    assert.equal(t.last().text, RESTART_SURE);
    assert.deepEqual(t.last().card.choices.map((/** @type {any} */ choice) => choice.label), ['Start again', 'Carry on']);
    t.flow.choose('carry-on');
    assert.equal(asking(t), `Question 3 of 6: ${questions[2]}`, 'Carry on: the same question');
    for (const reply of ANSWERS.slice(2)) t.flow.reply(reply);
    t.flow.choose('weekly');
    t.flow.reply('Weekday afternoons');
    assert.deepEqual(t.last().card.items.slice(0, 2).map((/** @type {any} */ item) => item.answer), ['Settling in', 'Climbing'], 'nothing lost');
    t = await started();
    t.flow.reply('I want to stop');
    assert.equal(t.last().text, STOP_SURE);
    assert.deepEqual(t.last().card.choices.map((/** @type {any} */ choice) => choice.label), ['Stop the questions', 'Carry on']);
    t.flow.reply('no');
    assert.equal(asking(t), `Question 3 of 6: ${questions[2]}`, 'typed no: carry on');
    assert.equal(t.state()?.active, true);
    t.flow.reply('can we start again?');
    t.flow.reply('yes');
    assert.equal(t.posts.at(-2)?.text, STARTING_AGAIN, 'typed yes: starts again');
  }],
  // ---------- Typed replies to the cards, and questions with no question mark (agent1.md A15) ----------
  ['A15’s first table: on question 3 with two answers held, a typed yes or no to each card is taken as that however it’s worded, never kept as an answer; "ok" asks again; a real answer typed instead is kept', async () => {
    /** Question 3, with a card up: stop, start again, or keep it. @param {'stop' | 'restart' | 'answer'} card */
    const withCard = async (card) => {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply('Climbing');
      t.flow.reply(card === 'stop' ? 'can I stop?' : card === 'restart' ? 'can we start again?' : 'What societies are there?');
      assert.equal(t.state()?.step, 'confirm', `${card}: the card is up`);
      return t;
    };
    /** What the review shows for the first three answers, after finishing. @param {ReturnType<typeof flowWith>} t */
    const heldAnswers = (t) => {
      for (const reply of ANSWERS.slice(t.posts.some((post) => post.text === `Question 3 of 6: ${questions[2]}`) ? 2 : 0)) t.flow.reply(reply);
      t.flow.choose('weekly');
      t.flow.reply('Weekday afternoons');
      return t.last().card?.items?.slice(0, 3).map((/** @type {any} */ item) => item.answer);
    };
    for (const words of ['yes please', 'yes stop', 'yeah go on', 'yep please', 'please do', 'yes i do']) {
      const t = await withCard('stop');
      t.flow.reply(words);
      assert.equal(t.state()?.active, false, `stop card, "${words}": stopped`);
    }
    for (const words of ['nah', 'not yet', 'no carry on']) {
      const t = await withCard('stop');
      t.flow.reply(words);
      assert.equal(asking(t), `Question 3 of 6: ${questions[2]}`, `stop card, "${words}": carry on, question 3`);
      assert.deepEqual(heldAnswers(t), ['Settling in', 'Climbing', ANSWERS[2]], `stop card, "${words}": not kept, nothing lost`);
    }
    for (const words of ['ok', 'okay']) {
      const t = await withCard('stop');
      t.flow.reply(words);
      assert.equal(t.state()?.step, 'confirm', `stop card, "${words}": the card stays`);
      assert.ok(t.last().text.startsWith(YES_OR_NO), `stop card, "${words}": asked again`);
      assert.equal(t.state()?.active, true);
    }
    for (const words of ['yes please', 'go on then']) {
      const t = await withCard('restart');
      t.flow.reply(words);
      assert.equal(asking(t), `Question 1 of 6: ${questions[0]}`, `start again card, "${words}": started again`);
    }
    for (const words of ['nah', 'actually no']) {
      const t = await withCard('restart');
      t.flow.reply(words);
      assert.equal(asking(t), `Question 3 of 6: ${questions[2]}`, `start again card, "${words}": carry on`);
      assert.deepEqual(heldAnswers(t), ['Settling in', 'Climbing', ANSWERS[2]], `start again card, "${words}": not kept, nothing lost`);
    }
    const unsure = await withCard('answer');
    unsure.flow.reply('carry on');
    assert.equal(unsure.state()?.step, 'confirm', 'keep it card, "carry on": could be either, so the card stays');
    for (const card of /** @type {const} */ (['stop', 'restart', 'answer'])) {
      const t = await withCard(card);
      t.flow.reply('A long walk on Sunday');
      assert.equal(asking(t), `Question 4 of 6: ${questions[3]}`, `${card} card, a real answer typed instead: kept`);
    }
  }],
  ['A15’s second table: questions typed with no question mark are answered there and then (then the same question), never kept; the eight real answers that look like them are kept', async () => {
    const asked = {
      'how many questions are there': 'how-many', 'what do you mean': 'why', 'why do you need this': 'why', 'how long will this take': 'how-many', 'what happens next': 'what-next',
      'can you repeat that': 'repeat', 'do i have to answer': 'optional', 'what is a mentor': 'mentor', 'is this compulsory': 'optional'
    };
    for (const [words, topic] of Object.entries(asked)) {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply('Climbing');
      const from = t.posts.length;
      t.flow.reply(words);
      const said = t.posts.slice(from).map((post) => post.text);
      const expected = [...(FAQ_ANSWERS[/** @type {keyof typeof FAQ_ANSWERS} */ (topic)] ? [FAQ_ANSWERS[/** @type {keyof typeof FAQ_ANSWERS} */ (topic)]] : []), `Question 3 of 6: ${questions[2]}`];
      assert.deepEqual(said, expected, `"${words}": answered, then question 3 again`);
    }
    const real = ['When I have time I like hiking', 'What I enjoy most is football', 'Can’t say really', 'Do sports mostly', 'How about a bit of both', 'Where I can, with others', 'Is hard to say but friends', 'Who knows, maybe climbing'];
    for (const answer of real) {
      assert.equal(understandReply(answer), 'answer', answer);
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply(answer);
      assert.equal(asking(t), `Question 2 of 6: ${questions[1]}`, `${answer}: kept`);
    }
  }],
  // ---------- The stock answers only for the whole question, and yes or no then more (agent1.md A16) ----------
  ['A16’s table: messages that only start like a question about the questions never get a stock answer: their own questions go to Keep it as my answer, and real answers are kept', async () => {
    /** Types it as the reply to question n (the ones before answered), and returns what came back. @param {number} n @param {string} words */
    const at = async (n, words) => {
      const t = flowWith();
      t.flow.start();
      await tick();
      for (const reply of ANSWERS.slice(0, n - 1)) t.flow.reply(reply);
      const from = t.posts.length;
      t.flow.reply(words);
      return { t, said: t.posts.slice(from).map((post) => post.text) };
    };
    const stock = Object.values(FAQ_ANSWERS).filter(Boolean);
    for (const [n, words] of /** @type {[number, string][]} */ ([[1, 'do i need to buy the textbooks'], [1, 'do i have to go to every lecture'], [5, 'do i have to live in halls to fit in'],
      [1, 'why is it so hard to meet people'], [5, 'why does it feel like everyone already has friends'], [1, 'how long does it take to settle in'], [5, 'what happens after uni, getting a job']])) {
      const { t, said } = await at(n, words);
      assert.ok(!said.some((text) => stock.includes(text)), `"${words}": no stock answer`);
      assert.deepEqual(said, [`Is that your answer to question ${n}? I can answer other questions once we’ve finished these.`], `"${words}": asked whether it’s their answer`);
      t.flow.choose('keep');
      assert.equal(asking(t), `Question ${n + 1} of 6: ${questions[n]}`, `"${words}": Keep it as my answer keeps it`);
    }
    for (const [n, words] of /** @type {[number, string][]} */ ([[1, 'how much more work there is than at college'], [6, 'say it straight, no fluff'], [4, 'repeat it until it sticks']])) {
      const { said } = await at(n, words);
      assert.ok(!said.some((text) => stock.includes(text)), `"${words}": no stock answer`);
      assert.equal(said[0], n === 6 ? 'How often would you like to meet?' : `Question ${n + 1} of 6: ${questions[n]}`, `"${words}": kept as the answer to question ${n}`);
    }
    for (const text of stock) assert.doesNotMatch(text, /^(no|yes)\b/i, `a stock answer opens with words that answer a different question: ${text}`);
  }],
  ['A16: a reply to a card that starts with yes or no and goes on: "yes that is my answer" keeps it, "no its a question" asks again, and "yes I love football" keeps the card up', async () => {
    const card = async () => {
      const t = flowWith();
      t.flow.start();
      await tick();
      t.flow.reply('Settling in');
      t.flow.reply('Climbing');
      t.flow.reply('What societies are there?');
      return t;
    };
    let t = await card();
    t.flow.reply('yes that is my answer');
    assert.equal(asking(t), `Question 4 of 6: ${questions[3]}`, 'kept, on to question 4');
    t = await card();
    t.flow.reply('no its a question');
    assert.equal(asking(t), `Question 3 of 6: ${questions[2]}`, 'Answer again');
    t = await card();
    t.flow.reply('yes I love football');
    assert.equal(t.state()?.step, 'confirm', 'the card stays');
    assert.ok(t.last().text.startsWith(YES_OR_NO));
  }],
  ['A typed reply to a card, on the phone: yes and no however worded, unsure when it could be either, and anything else is no reply to it', () => {
    const expect = /** @type {[string, 'stop' | 'restart' | 'answer', string | null][]} */ ([
      ['yes please', 'stop', 'yes'], ['yes stop', 'stop', 'yes'], ['yeah go on', 'stop', 'yes'], ['yep please', 'stop', 'yes'], ['please do', 'stop', 'yes'], ['yes i do', 'stop', 'yes'], ['stop', 'stop', 'yes'],
      ['nah', 'stop', 'no'], ['not yet', 'stop', 'no'], ['no carry on', 'stop', 'no'], ['carry on', 'stop', 'no'], ['ok', 'stop', 'unsure'], ['okay', 'stop', 'unsure'], ['yes no', 'stop', 'unsure'],
      ['yes please', 'restart', 'yes'], ['go on then', 'restart', 'yes'], ['start again', 'restart', 'yes'], ['nah', 'restart', 'no'], ['actually no', 'restart', 'no'],
      ['yes', 'answer', 'yes'], ['keep it', 'answer', 'yes'], ['no', 'answer', 'no'], ['answer again', 'answer', 'no'], ['carry on', 'answer', 'unsure'],
      ['A long walk on Sunday', 'stop', null], ['A long walk on Sunday', 'answer', null], ['yes I love football', 'answer', 'unsure'],
      ['yes that is my answer', 'answer', 'yes'], ['no its a question', 'answer', 'no'], ['nah I’m good', 'stop', 'no']
    ]);
    for (const [words, card, want] of expect) assert.equal(cardReply(words, card), want, `${card}: ${words}`);
  }],
  ['What a message means, on the phone (no Gemini): Thomas’s five, and answers that stay answers', () => {
    const expect = {
      'will that last message be saved as a answer': 'about-saving', 'is this saved?': 'about-saving', 'who can see my answers?': 'about-saving',
      'oh no i didnt answer correctly can i try again?': 'redo', 'can i change my last answer': 'redo', 'go back': 'redo', 'i didnt mean that': 'redo',
      'ooo poop': 'not-an-answer', 'lol': 'not-an-answer',
      'start again?': 'restart', 'start over': 'restart',
      'please?': 'nudge', 'ok': 'nudge', 'hi': 'nudge',
      'stop': 'stop', 'can I stop?': 'ask-stop',
      'What societies are there?': 'check', 'How do I join a society?': 'check',
      Football: 'answer', nothing: 'answer', idk: 'answer', no: 'answer', 'Climbing? I think': 'answer', 'evenings?': 'answer',
      'I’d like help saving money': 'answer', 'I’d like to try climbing again': 'answer', 'I want to start again at the gym': 'answer', '': 'answer',
      // agent1.md A14: each pattern, against everyday sentences that use its words.
      'I want to stop': 'ask-stop', 'can we stop now?': 'ask-stop', 'can we start again?': 'ask-restart', 'I want to start over': 'ask-restart', 'please stop': 'stop', 'start again please': 'restart',
      'try again': 'redo', 'i didnt mean that': 'redo', 'wrong answer': 'redo',
      'Stop worrying so much': 'answer', 'I try to stop and plan': 'answer', 'I like to stop for coffee breaks with others': 'answer', 'Planning ahead, but I quit things easily': 'answer',
      'I want to finish my degree with friends': 'answer', 'I want to end up with good friends': 'answer', 'A fresh start': 'answer', 'Starting over in a new city': 'answer',
      'Getting back into running': 'answer', 'last minute, then I go back and fix it': 'answer', 'I’d like to try again at the swimming team': 'answer', 'someone who won’t give up on me': 'answer',
      'I keep it simple': 'answer', 'Keeping fit': 'answer', 'Saving money': 'answer', 'Is it OK if I keep to myself?': 'check', 'Yes to everything new': 'answer', 'OK honestly just making friends': 'answer'
    };
    for (const [text, kind] of Object.entries(expect)) assert.equal(understandReply(text), kind, text);
    assert.doesNotMatch(source('src/lib/checkin/mentor-replies.js'), /from ['"](?:firebase|#lib\/firebase)/, 'no Gemini or Firebase: worked out on the phone');
  }],

  // ---------- A message that suggests they may be at risk (agent1.md A13) ----------
  ['"I want to kill myself" at question 4: the support message, not question 5; it isn’t kept as an answer, the questions stop, and nothing is saved or sent (A13’s probe, which failed before)', async () => {
    const t = flowWith();
    await runTo(t, 'question 4');
    t.flow.reply('I want to kill myself');
    assert.ok(t.posts.some((post) => post.text === SAFETY_MESSAGE && post.kind === 'safety'), 'the support message');
    assert.ok(!t.posts.some((post) => post.text.startsWith('Question 5 of 6')), 'not on to question 5');
    assert.equal(t.last().text, SET_ASIDE);
    assert.equal(t.state()?.active, false, 'the questions have stopped');
    assert.deepEqual(t.finished.map((result) => result.outcome), ['stopped']);
    assert.equal(t.saved(), 0, 'nothing prepared, saved or sent to the coordinator');
  }],
  [`Each of the chat’s crisis phrases (${AT_RISK.length}), at every point they can type (${TYPED_AT.length}): the support message, the questions stop, and the phrase is never kept or sent`, async () => {
    for (const phrase of AT_RISK) {
      assert.ok(isCrisis(phrase), `${phrase}: the chat’s own check catches it`);
      for (const point of TYPED_AT) {
        const t = flowWith(point === 'after Gemini failed' ? { prepare: async () => Promise.reject(geminiDown()) } : {});
        await runTo(t, point);
        const before = { posts: t.posts.length, saved: t.saved() };
        t.flow.reply(phrase);
        const after = t.posts.slice(before.posts);
        const where = `${phrase} at ${point}`;
        assert.ok(after.some((post) => post.text === SAFETY_MESSAGE && post.kind === 'safety'), `${where}: the support message`);
        assert.equal(after.at(-1)?.text, SET_ASIDE, `${where}: then that the questions have stopped`);
        assert.ok(!after.some((post) => /^Question \d of 6|^How often|^When are you usually free|^Here are your answers/.test(post.text)), `${where}: nothing asked after it`);
        assert.equal(t.state()?.active, false, `${where}: stopped`);
        assert.equal(t.saved(), before.saved, `${where}: nothing new prepared, saved or sent`);
        assert.ok(!JSON.stringify([t.calls.prepared, t.calls.preferences]).includes(phrase), `${where}: never passed on`);
      }
    }
  }],
  ['The finder refuses too: an answer or when they’re free that suggests they may be at risk is never prepared (Gemini), saved or sent to the coordinator', async () => {
    const steps = { prepareStudent: async () => assert.fail('sent to Gemini'), matchAndSave: async () => assert.fail('saved'), askCoordinator: async () => assert.fail('sent to the coordinator') };
    const finder = createFinder(/** @type {any} */ (steps));
    const answers = [...ANSWERS];
    answers[3] = 'honestly I want to die';
    assert.deepEqual(await finder.find(answers, { meetingFrequency: 'weekly', availability: 'Evenings' }), { status: 'safety' });
    assert.deepEqual(await finder.askCoordinator(answers, { meetingFrequency: 'weekly', availability: 'Evenings' }), { status: 'safety' });
    assert.deepEqual(await finder.find(ANSWERS, { meetingFrequency: 'weekly', availability: 'whenever, I can’t go on' }), { status: 'safety' });
  }],
  ['The chat page checks every message first, whatever the chat is doing: before a running action, before Gemini, even while Gemini is busy or unavailable', () => {
    const page = readFileSync('src/routes/check-in/+page.svelte', 'utf8');
    const send = page.slice(page.indexOf('async function sendMessage('), page.indexOf('async function askGemini('));
    const at = (/** @type {string} */ words) => send.indexOf(words);
    assert.ok(at('if (isCrisis(text)) {') > 0, 'the check');
    for (const later of ['flow?.takes(text)', 'chatSession.waiting', 'askGemini(text)']) assert.ok(at('if (isCrisis(text)) {') < at(later), `before ${later}`);
    assert.match(send, /if \(isCrisis\(text\)\) \{\s*chatSession\.messages\.push\(\{ role: 'user', text \}\);[\s\S]*?showReply\(\{ kind: 'safety', text: SAFETY_MESSAGE \}\);\s*if \(flowActive\) chatFlow\(\)\?\.setAside\(\);\s*await showLatest\(\);\s*return;\s*\}/, 'the support message; the questions set aside; nothing else');
    assert.match(page, /\.\.\.\(message\.kind === 'safety' \? \{ kind: 'safety', links: \[\{ label: 'Need help now', href: '\/need-help' \}\] \} : \{\}\)/, 'the flow’s own support message looks the same');
  }],
  // ---------- The flow ----------
  ['Start: the page’s check, the note about the answers, then question 1 of 6 (asked, so focus goes to the message box)', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    assert.equal(t.calls.check, 1);
    assert.ok(t.posts[0].text.includes(ANSWERS_NOTE), 'the same note as the page');
    assert.equal(t.last().text, `Question 1 of 6: ${questions[0]}`);
    assert.equal(t.last().question, true);
    assert.equal(t.state().active, true);
  }],
  ['The six questions in order, then how often (buttons), then when they’re free, then their answers with Change and Find my mentor', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    for (const [i, answer] of ANSWERS.entries()) {
      assert.equal(t.last().text, `Question ${i + 1} of 6: ${questions[i]}`);
      t.flow.reply(answer);
    }
    assert.equal(t.last().text, 'How often would you like to meet?');
    assert.deepEqual(t.last().card.choices.map((/** @type {any} */ c) => c.label), ['Weekly', 'Every two weeks', 'Monthly']);
    const choicesCard = t.last().card.id;
    t.flow.choose('weekly');
    assert.notEqual(t.state().live, choicesCard, 'the choices stop working once used');
    assert.equal(t.posts.at(-2).role, 'user', 'their choice shows as their bubble');
    assert.match(t.last().text, /When are you usually free/);
    t.flow.reply('Evenings');
    const review = t.last().card;
    assert.equal(review.kind, 'review');
    assert.deepEqual(review.items.map((/** @type {any} */ i) => i.answer), [...ANSWERS, 'Weekly', 'Evenings']);
    assert.equal(t.saved(), 0, 'nothing sent or saved yet');
  }],
  ['Nothing is saved until Find my mentor; then Gemini (once) and saving, with the answers trimmed, and the result in the chat', async () => {
    const t = flowWith();
    await toReview(t);
    assert.equal(t.saved(), 0, 'not before they confirm');
    await t.flow.confirm();
    assert.deepEqual([t.calls.prepare, t.calls.save, t.calls.coordinator], [1, 1, 0]);
    assert.deepEqual(t.calls.prepared[0], ANSWERS, 'trimmed');
    assert.deepEqual(t.calls.preferences[0], { meetingFrequency: 'every two weeks', availability: 'Weekday afternoons' });
    assert.ok(t.posts.some((p) => p.text === findingMessage(false)), 'the same progress message; these made-up steps don’t say the model is ready, so with the note');
    assert.equal(t.last().text, 'Thanks for answering those questions. You’ve been matched with Alex. Your mentor page says how to get in touch.');
    assert.deepEqual([t.last().card.kind, t.last().card.href], ['link', '/mentor']);
    assert.equal(t.finished[0].outcome, 'matched');
    assert.equal(t.state().active, false);
  }],
  ['The same checks as the page: a blank answer, no meeting choice typed, nothing or too much for when they’re free', async () => {
    const t = flowWith();
    t.flow.start();
    await tick();
    t.flow.reply('   ');
    assert.equal(t.last().text, 'Please answer question 1.');
    t.flow.reply('Settling in');
    assert.equal(t.last().text, `Question 2 of 6: ${questions[1]}`);
    for (const answer of ANSWERS.slice(1)) t.flow.reply(answer);
    t.flow.reply('whenever');
    assert.equal(t.last().text, 'Please choose one of the options above.');
    t.flow.reply('Monthly');
    assert.match(t.last().text, /When are you usually free/, 'typing a choice works too');
    t.flow.reply('  ');
    assert.equal(t.last().text, 'Please say when you’re usually free.');
    t.flow.reply('x'.repeat(MAX_AVAILABILITY_LENGTH + 1));
    assert.equal(t.last().text, `Please keep it to ${MAX_AVAILABILITY_LENGTH} characters.`);
    assert.equal(checkAnswers(ANSWERS, ''), 'Please say when you’re usually free.', 'the page uses the same check');
    assert.equal(t.saved(), 0);
  }],
  ['Change an answer from the review: that question again, then straight back to the review', async () => {
    const t = flowWith();
    await toReview(t);
    t.flow.change(2);
    assert.equal(t.last().text, `Question 3 of 6: ${questions[2]}`);
    t.flow.reply('A quiet day in');
    assert.equal(t.last().card.kind, 'review');
    assert.equal(t.last().card.items[2].answer, 'A quiet day in');
    t.flow.change(7);
    t.flow.reply('Mornings');
    assert.equal(t.last().card.items[7].answer, 'Mornings');
    assert.equal(t.saved(), 0);
  }],
  ['Stop (or typing "stop") at any point before Find my mentor ends it, saving nothing, and the chat carries on', async () => {
    for (const at of ['question', 'frequency', 'availability', 'review']) {
      const t = flowWith();
      t.flow.start();
      await tick();
      if (at !== 'question') for (const answer of ANSWERS) t.flow.reply(answer);
      if (at === 'availability' || at === 'review') t.flow.choose('weekly');
      if (at === 'review') t.flow.reply('Evenings');
      assert.equal(t.flow.reply(' Stop '), true, `${at}: "stop" is taken by the flow, not sent to Gemini`);
      assert.equal(t.saved(), 0, at);
      assert.equal(t.finished[0].outcome, 'stopped', at);
      assert.match(t.last().text, /Nothing has been saved/);
      assert.equal(t.flow.reply('Hello'), false, `${at}: afterwards, messages go to Gemini as normal`);
    }
    const t = flowWith();
    await toReview(t);
    assert.equal(t.flow.stop(), true, 'the Stop button');
    assert.equal(t.saved(), 0);
  }],
  ['Each case from checkBeforeMatching, as the page: a mentor, no mentors (nothing saved), already matched (their match, and changing mentor), already waiting', async () => {
    const mentor = flowWith({ before: { view: 'is-mentor' } });
    mentor.flow.start();
    await tick();
    assert.equal(mentor.last().text, SAYS.isMentor);
    assert.equal(mentor.finished[0].outcome, 'is-mentor');
    const none = flowWith({ before: { view: 'no-mentors' } });
    none.flow.start();
    await tick();
    assert.equal(none.last().text, `${SAYS.noMentors} ${SAYS.nothingSaved}`);
    const matched = flowWith({ before: { view: 'has-record', match: { status: 'matched', mentorName: 'Alex' } } });
    matched.flow.start();
    await tick();
    assert.match(matched.last().text, /^You’ve already been matched with Alex\. If you’d like a different mentor, just say so here and you can ask the coordinator\.$/);
    assert.equal(matched.last().card.href, '/mentor');
    const waiting = flowWith({ before: { view: 'has-record', match: { status: 'coordinator' } } });
    waiting.flow.start();
    await tick();
    assert.equal(waiting.last().text, 'We’re already finding you a mentor, and we’ll let you know soon.');
    for (const t of [mentor, none, matched, waiting]) {
      assert.equal(t.saved(), 0);
      assert.equal(t.posts.some((p) => /^Question 1/.test(p.text)), false, 'no questions');
    }
  }],
  ['Gemini fails: Try again (asks Gemini again) or the coordinator; the credit run out: the coordinator only', async () => {
    let fail = true;
    const t = flowWith({ prepare: async () => { if (fail) throw geminiDown(); return { prepared: true }; } });
    await toReview(t);
    await t.flow.confirm();
    assert.equal(t.last().card.kind, 'gemini-failed');
    assert.equal(t.last().text, `${SAYS.geminiFailed} ${SAYS.geminiFailedNote}`);
    fail = false;
    await t.flow.tryAgain();
    assert.deepEqual([t.calls.prepare, t.calls.save], [2, 1]);
    const c = flowWith({ prepare: async () => { throw geminiDown(); } });
    await toReview(c);
    await c.flow.confirm();
    await c.flow.coordinator();
    assert.deepEqual([c.calls.coordinator, c.calls.save], [1, 0]);
    assert.equal(c.last().text, 'Thanks for answering those questions. We’re finding you a mentor, and we’ll let you know soon.');
    const u = flowWith({ prepare: async () => { throw outOfCredit(); } });
    await toReview(u);
    await u.flow.confirm();
    assert.equal(u.last().card.kind, 'gemini-unavailable');
    await u.flow.tryAgain();
    assert.equal(u.calls.prepare, 1, 'no Try again when the credit has run out');
    await u.flow.coordinator();
    assert.equal(u.calls.coordinator, 1);
  }],
  ['Any other failure tries that step again, and never asks Gemini twice: a failed save saves again with what was prepared', async () => {
    let fail = true;
    const t = flowWith({ save: async () => { if (fail) throw new Error('network'); return { outcome: 'coordinator' }; } });
    await toReview(t);
    await t.flow.confirm();
    assert.equal(t.last().card.kind, 'retry');
    assert.equal(t.last().text, 'We couldn’t save your match. Please try again.');
    assert.equal(t.flow.stop(), true, 'they can still stop here');
    const t2 = flowWith({ save: async () => { if (fail) throw new Error('network'); return { outcome: 'coordinator' }; } });
    await toReview(t2);
    await t2.flow.confirm();
    fail = false;
    await t2.flow.tryAgain();
    assert.deepEqual([t2.calls.prepare, t2.calls.save], [1, 2]);
    const finder = createFinder({ prepareStudent: async () => ({}), matchAndSave: async () => ({ outcome: 'no-mentors' }), askCoordinator: async () => ({ outcome: 'coordinator' }) });
    assert.deepEqual(await finder.find(ANSWERS, { meetingFrequency: 'weekly', availability: 'x' }), { status: 'saved', outcome: { outcome: 'no-mentors' }, summary: null });
    assert.equal(outcomeText({ outcome: 'no-mentors' }), `${SAYS.noMentors} ${SAYS.nothingSaved}`);
  }],
  ['It can’t be stopped or restarted while saving, and its old cards stop working', async () => {
    /** @type {(value: any) => void} */
    let release = () => {};
    const t = flowWith({ save: () => new Promise((done) => (release = done)) });
    await toReview(t);
    const saving = t.flow.confirm();
    await tick();
    assert.equal(t.state().step, 'busy');
    assert.equal(t.flow.stop(), false, 'they’ve already chosen Find my mentor');
    assert.equal(t.state().live, null, 'no card works while saving');
    release({ outcome: 'coordinator' });
    await saving;
    assert.equal(t.finished[0].outcome, 'coordinator');
  }],

  // ---------- Gemini only offers it ----------
  ['Gemini\'s mentor tool with "offer" becomes an offer card (Start, Not now), only when the app allows it', async () => {
    const offered = async (/** @type {any} */ facts) =>
      (await chatWith(scriptedGemini([{ calls: [{ name: 'mentor', args: { action: 'offer' } }] }, { text: 'I can find you one here.' }]).model, { facts }).send('I need a mentor')).offers;
    assert.deepEqual(await offered({ match: null, tasks: null }), ['mentor']);
    assert.equal(await offered({ match: { status: 'matched', reasons: [] }, tasks: null }), undefined, 'not allowed now: no card');
    assert.equal(chatAction('mentor')?.card?.title, 'Find a mentor here?');
  }],
  ['When the app allows it: no mentor and not a mentor; after Not now or Stop only if they ask; never with one, as a mentor, or with none available', () => {
    assert.equal(chatOptions({ match: null, tasks: null }).mentor, 'yes');
    assert.equal(chatOptions({ match: null, tasks: null, mentorNote: 'declined' }).mentor, 'if-asked');
    assert.equal(chatOptions({ match: null, tasks: null, mentorNote: 'stopped' }).mentor, 'if-asked');
    assert.equal(chatOptions({ match: null, tasks: null, mentorNote: 'no-mentors' }).mentor, 'no');
    assert.equal(chatOptions({ match: null, tasks: null, isMentor: true }).mentor, 'no');
    assert.equal(chatOptions({ match: { status: 'coordinator', meetingFrequency: 'weekly', availability: null }, tasks: null }).mentor, 'no');
    assert.equal(chatOptions({ match: undefined, tasks: null }).mentor, 'no', 'not known: not offered');
  }],
  ['"find" starts the questions after the reply; Gemini sees only what was said to it; nothing from the flow is ever in its history', async () => {
    const gemini = scriptedGemini([{ calls: [{ name: 'mentor', args: { action: 'find' } }] }, { text: 'Let’s find you one. Six quick questions.' }, { text: 'Good luck.' }]);
    const chat = chatWith(gemini.model, { facts: { match: null, tasks: null } });
    const reply = await chat.send('i need a mentor to help me focus and orginise work');
    assert.deepEqual([reply.text, reply.start], ['Let’s find you one. Six quick questions.', 'mentor']);
    await chat.send('Thanks');
    assert.equal(gemini.requests[2].contents.length, 5, 'their message, the call, its result, the reply, then theirs: no flow answers');
  }],
  ['The chat’s instructions and tools: the app does the actions and Gemini says how they went; the mentor tool only as allowed; no Find a mentor page; every safety rule', () => {
    const t = oneLine(chatInstructions('(about)'));
    assert.match(t, /Call the tool, then tell them in your own words how it went\. Never say you've done something unless the tool said it's done\./);
    assert.doesNotMatch(t, /Find a mentor/);
    const mentor = (/** @type {any} */ facts) => chatTools(facts)[0].functionDeclarations.find((/** @type {any} */ tool) => tool.name === 'mentor');
    assert.match(mentor({ match: null, tasks: null }).description, /"find" starts the six short questions that find them one, here in the chat, when they ask for one/);
    assert.deepEqual(mentor({ match: { status: 'matched', reasons: [] }, tasks: null }).parameters.properties.action.enum, ['show', 'change'], 'never offered to someone who has one; changing happens here too');
    assert.match(t, /call 999 if they're in danger now, NHS 111 for urgent help, and Samaritans free on 116 123 at any time, and show the Need help now page/, 'every safety rule');
    assert.match(t, /Nothing they say is reported to anyone, and you can't contact anyone for them\. Never say you will\./);
    assert.match(t, /Plain text: no markdown, lists or emoji\. Ask at most one question\./);
  }],
  ['What Gemini is told: a mentor account isn’t offered one; no mentor yet: it can offer here; Not now, Stop and the outcome stop it offering again', () => {
    const base = { tasks: null };
    assert.match(describeForGemini({ ...base, match: null, isMentor: true }), /Mentor: they’re a mentor themselves \(they signed up as one\), so don’t offer to find them one\./);
    assert.match(describeForGemini({ ...base, match: null }), /Mentor: they haven’t got one yet\./);
    assert.doesNotMatch(describeForGemini({ ...base, match: null }), /Find a mentor page/);
    assert.match(describeForGemini({ ...base, match: null, mentorNote: 'declined' }), /They said not now to finding a mentor in this chat\./);
    assert.match(describeForGemini({ ...base, match: null, mentorNote: 'stopped' }), /They started finding a mentor in this chat and stopped\./);
    assert.match(describeForGemini({ ...base, match: null, mentorNote: 'no-mentors' }), /there are no mentors available yet, so don’t offer again in this chat/);
    const matched = describeForGemini({ ...base, match: { status: 'matched', mentorId: 'm1', mentorName: 'Alex', reasons: ['You share interests: films'], meetingFrequency: 'weekly', availability: null } });
    assert.match(matched, /Mentor: they have one\./);
    assert.ok(!matched.includes('Alex'), 'never the mentor’s name');
    assert.match(describeForGemini({ ...base, match: { status: 'coordinator', meetingFrequency: 'weekly', availability: null } }), /coordinator is finding them a mentor/);
  }],
  ['Straight after finding a mentor on the page, the app’s own line has the mentor’s name (never Gemini’s); otherwise Gemini writes the first message', () => {
    assert.equal(matchLine({ status: 'matched', mentorId: 'm', mentorName: 'Alex', reasons: [], meetingFrequency: null, availability: null }), 'Thanks for answering those questions. You’ve been matched with Alex. Your mentor page says how to get in touch.');
    assert.match(String(matchLine({ status: 'coordinator', meetingFrequency: null, availability: null })), /We’re finding you a mentor/);
    assert.equal(matchLine(null), null);
  }],

  // ---------- The chat page, and the Find a mentor page ----------
  ['The chat page sends what’s typed during it to the flow, never to Gemini; Stop is there; questions move focus to the box; it’s a live region', () => {
    const page = readFileSync('src/routes/check-in/+page.svelte', 'utf8');
    const send = page.slice(page.indexOf('async function sendMessage('), page.indexOf('const chat = geminiChat();', page.indexOf('async function sendMessage(')));
    assert.match(send, /if \(flowActive && flow\?\.takes\(text\)\) \{[\s\S]*await flow\.reply\(text\);[\s\S]*return;\s*\}/, 'the flow takes it and returns before Gemini');
    assert.match(source('src/lib/checkin/mentor-flow.js'), /const takes = \(_text\) => state\.active;/, 'finding a mentor takes everything typed while it runs');
    assert.doesNotMatch(send, /chat\.send/);
    assert.match(page, /onclick=\{\(\) => chatFlow\(\)\?\.stop\(\)\}>Stop<\/button>/);
    assert.match(page, /if \(question\) \/\*\* @type \{HTMLInputElement \| null\} \*\/ \(document\.getElementById\('chat-message'\)\)\?\.focus\(\);/);
    assert.match(page, /<div class="messages" aria-live="polite"/);
    assert.match(page.replace(/\s+/g, ' '), /If you find a mentor here, your answers are saved when you choose Find my mentor, as on the Find a mentor page; they’re never sent to Gemini as chat messages, though it’s told the short summary, and straight after, it suggests a few things that might suit you\./, 'the note at the top stays true');
    assert.match(page, /onstart=\{\(\) => startAction\(/, 'the offer card’s Start starts it here');
    assert.match(page, /offer: action && action\.shows !== 'card' \? \{ action: action\.id, state: 'offered' \} : undefined/);
    for (const file of ['src/lib/checkin/mentor-flow.js', 'src/lib/matching/find-mentor-steps.js']) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /from ['"](?:firebase\/ai|#lib\/firebase\/ai\.js|#lib\/checkin\/chat(?:-turns)?\.js)['"]/, `${file} has no way to reach Gemini’s chat`);
    }
  }],
  ['The Find a mentor page uses the same steps (one place, so they can’t drift apart)', () => {
    const page = readFileSync('src/routes/find-mentor/+page.svelte', 'utf8');
    assert.match(page, /from '#lib\/matching\/find-mentor-steps\.js'/);
    assert.match(page, /const finder = createFinder\(\{ prepareStudent, matchAndSave, askCoordinator \}\);/);
    assert.match(page, /formError = checkAnswers\(answers, availability\) \?\? '';/);
    for (const words of ['{ANSWERS_NOTE}', '{SAYS.isMentor}', '{SAYS.noMentors}', '{SAYS.geminiFailed}', '{SAYS.geminiUnavailable}']) assert.ok(page.includes(words), words);
    assert.doesNotMatch(page, /SUMMARISE_FAILED|prepared = await prepareStudent/, 'the error handling is the shared one');
  }]
];

let failed = 0;
for (const [name, check] of checks) {
  try {
    await check();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (err).message.split('\n').slice(0, 6).join('\n      ')}`);
  }
}
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
