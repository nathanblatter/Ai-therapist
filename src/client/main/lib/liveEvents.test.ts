import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../components/ChatLog';
import { createLiveCaptions, createLiveEventRouter, type LiveHandlers, type MessagesChange } from './liveEvents';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Handlers that record what they were told, in order. */
function router() {
  const seen: unknown[][] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void seen.push([name, ...args]);
  const on: LiveHandlers = {
    onStarted: note('started'),
    onSpeech: note('speech'),
    onDelegation: note('delegation'),
    onToolCall: note('toolCall'),
    onClosed: note('closed'),
    onApiError: note('apiError'),
    onLifecycle: note('lifecycle'),
  };
  const route = createLiveEventRouter(on);
  // Read straight after the call: whatever is not there by then was not synchronous.
  const send = (event: unknown) => {
    seen.length = 0;
    route(JSON.stringify(event));
    return [...seen];
  };
  return send;
}

describe('createLiveEventRouter', () => {
  it('tells the page about a close and an error at once, before anything else', () => {
    const send = router();
    const closed = { type: 'session.closed', reason: 'content', usage: { seconds: 9 } };
    expect(send(closed)).toEqual([
      ['closed', { reason: 'content', usage: { seconds: 9 } }],
      ['lifecycle', closed],
    ]);
    const error = { type: 'error', error: { code: 'content_filter', message: 'stopped' } };
    expect(send(error)).toEqual([
      ['apiError', { code: 'content_filter', message: 'stopped' }],
      ['lifecycle', error],
    ]);
  });

  it('passes on a close and an error that say nothing', () => {
    const send = router();
    expect(send({ type: 'session.closed' })[0]).toEqual(['closed', { reason: undefined, usage: undefined }]);
    expect(send({ type: 'error' })[0]).toEqual(['apiError', undefined]);
  });

  it('reads the start and the delegation', () => {
    const send = router();
    expect(send({ type: 'session.started', session: { id: 'v1' } })[0]).toEqual(['started', 'v1']);
    expect(send({ type: 'session.started' })[0]).toEqual(['started', null]);
    expect(send({ type: 'session.delegation.created' })[0]).toEqual(['delegation']);
  });

  it('reports speech even with no words in it, and keeps it out of the events panel', () => {
    const send = router();
    expect(send({ type: 'session.input_transcript.delta', delta: 'hi' })).toEqual([
      ['speech', 'user', expect.any(Function)],
    ]);
    expect(send({ type: 'session.output_transcript.delta' })).toEqual([['speech', 'assistant', null]]);
  });

  it('ignores an event with no type, and only lists one it does not know', () => {
    const send = router();
    expect(send({ hello: 1 })).toEqual([]);
    expect(send({ type: 'session.updated' })).toEqual([['lifecycle', { type: 'session.updated' }]]);
  });

  describe('tool calls', () => {
    const item = { type: 'function_call', name: 'show_resource_card', call_id: 'c1', arguments: '{"a":1}' };
    const nested = (event: unknown) => ({ type: 'response.event', event });
    const done = (change: Record<string, unknown> = {}) =>
      nested({ type: 'response.output_item.done', item: { ...item, ...change } });

    it('reads a finished call from its envelope', () => {
      expect(router()(done())[0]).toEqual(['toolCall', { callId: 'c1', name: 'show_resource_card', args: { a: 1 } }]);
    });

    it('still makes the call when its arguments are missing or broken', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      for (const args of [undefined, '', '{broken']) {
        expect(router()(done({ arguments: args }))[0]).toEqual([
          'toolCall',
          { callId: 'c1', name: 'show_resource_card', args: {} },
        ]);
      }
    });

    it.each([
      ['another nested event', nested({ type: 'response.function_call_arguments.done', item })],
      ['an item that is not a call', done({ type: 'message' })],
      ['a call with no name', done({ name: undefined })],
      ['a call with no id', done({ call_id: undefined })],
      ['an empty envelope', nested(undefined)],
    ])('%s is not one', (_what, event) => {
      expect(router()(event).map((s) => s[0])).toEqual(['lifecycle']);
    });
  });
});

describe('createLiveCaptions', () => {
  const run = (...fragments: Array<['user' | 'assistant', string, number, number]>) => {
    const caption = createLiveCaptions();
    let messages: ChatMessage[] = [];
    for (const [role, delta, start, end] of fragments) {
      const change: MessagesChange | null = caption(role, delta, start, end);
      if (change) messages = change(messages);
    }
    return messages.map((m) => [m.role, m.text]);
  };

  it('joins fragments exactly as they came, each speaker on their own row', () => {
    expect(
      run(
        ['assistant', 'How ', 0, 400],
        ['user', 'I', 300, 600],
        ['assistant', 'are  you?', 400, 800],
        ['user', "'m fine", 600, 900],
        ['user', '', 900, 1000],
      ),
    ).toEqual([
      ['assistant', 'How are  you?'],
      ['user', "I'm fine"],
    ]);
  });

  it('starts a new row more than two seconds away, on either side', () => {
    expect(run(['user', 'a', 5000, 5100], ['user', 'b', 7100, 7200])).toEqual([['user', 'ab']]);
    expect(run(['user', 'a', 5000, 5100], ['user', 'b', 7101, 7200])).toHaveLength(2);
    expect(run(['user', 'a', 5000, 5100], ['user', 'b', 2900, 3000])).toEqual([['user', 'ab']]);
    expect(run(['user', 'a', 5000, 5100], ['user', 'b', 2900, 2999])).toHaveLength(2);
  });

  it('puts a late fragment back in the earlier row it belongs to, and moves nothing', () => {
    expect(run(['user', 'first', 0, 1000], ['user', 'second', 9000, 9500], ['user', ' late', 1200, 1400])).toEqual([
      ['user', 'first late'],
      ['user', 'second'],
    ]);
  });

  it('a growing row keeps growing: its reach is the whole row', () => {
    expect(run(['user', 'a', 0, 1000], ['user', 'b', 2500, 4000], ['user', 'c', 5900, 6000])).toEqual([
      ['user', 'abc'],
    ]);
  });
});
