// Reimbursements (candidate picker), one write at a time, the pick lists, rejecting a failed publish,
// suggestions with no operations, and publish problems (retry).
import type { Suggestion } from '@budget-helper/contracts';
import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { detail, ID1, ID2, purchaseOp, purchaseRow, reimbursementOp, suggestion } from '../../test/factories';
import { renderApp } from '../../test/render';
import { server, TABS } from '../../test/server';

const rowRef = { rowNumber: 214, expected: { date: '2026-11-14', description: 'Dinner out', priceCents: 6000 } };

function serveOne(s: Suggestion, lists: Partial<Record<string, Suggestion[]>> = { pending: [s] }) {
  let current = s;
  server.use(
    http.get('*/api/suggestions', ({ request }) =>
      HttpResponse.json({ items: lists[new URL(request.url).searchParams.get('status') ?? ''] ?? [] }),
    ),
    http.get('*/api/suggestions/:id', () => HttpResponse.json(detail(current))),
  );
  return {
    set: (next: Suggestion) => {
      current = next;
    },
  };
}

describe('reimbursements', () => {
  const reimbursement = suggestion({ kind: 'reimbursement', operations: [reimbursementOp] });

  it('cannot be approved until the original row is picked; picking sends only the row number', async () => {
    const store = serveOne(reimbursement);
    const picks: unknown[] = [];
    server.use(
      http.get('*/api/suggestions/:id/candidates', () =>
        HttpResponse.json({
          adjusts: [
            {
              opIndex: 0,
              tabKey: 'spending',
              candidates: [
                {
                  rowNumber: 214,
                  row: {
                    date: '2026-11-14',
                    description: 'Dinner out',
                    category: 'Dining',
                    method: 'Card A',
                    priceCents: 6000,
                  },
                  score: 3,
                },
              ],
            },
          ],
        }),
      ),
      http.post('*/api/suggestions/:id/pick-row', async ({ request }) => {
        picks.push(await request.json());
        const next = { ...reimbursement, version: 1, operations: [{ ...reimbursementOp, rowRef }] };
        store.set(next);
        return HttpResponse.json(next);
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => {
      expect(approve).toBeDisabled();
    });
    expect(screen.getByText('Pick the original row for each reimbursement.')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Use this row' }));
    expect(await screen.findByText('Row 214 picked.')).toBeInTheDocument();
    expect(picks).toEqual([{ version: 0, opIndex: 0, rowNumber: 214 }]);
    expect(await screen.findByTestId('picked-row')).toHaveTextContent('Row 214: 11/14/2026 · Dinner out · $60.00');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });
  });

  it('says what to do when no row matches, and accepts a typed row number', async () => {
    serveOne(reimbursement);
    const picks: unknown[] = [];
    server.use(
      http.get('*/api/suggestions/:id/candidates', () =>
        HttpResponse.json({ adjusts: [{ opIndex: 0, tabKey: 'spending', candidates: [] }] }),
      ),
      http.post('*/api/suggestions/:id/pick-row', async ({ request }) => {
        picks.push(await request.json());
        return HttpResponse.json({ ...reimbursement, version: 1, operations: [{ ...reimbursementOp, rowRef }] });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByText(/approve it first, then refresh/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Row number'), '214');
    await user.click(screen.getByRole('button', { name: 'Use row' }));
    await waitFor(() => {
      expect(picks).toEqual([{ version: 0, opIndex: 0, rowNumber: 214 }]);
    });
  });

  it('does not pick a row while the form has unsaved changes', async () => {
    serveOne(reimbursement);
    server.use(
      http.get('*/api/suggestions/:id/candidates', () =>
        HttpResponse.json({ adjusts: [{ opIndex: 0, tabKey: 'spending', candidates: [] }] }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const change = await screen.findByLabelText('Price change');
    await user.clear(change);
    await user.type(change, '-20');
    expect(screen.getByText('Save or discard your changes before picking a row.')).toBeInTheDocument();
    expect(screen.getByLabelText('Row number')).toBeDisabled();
  });

  it('blocks every other action while a pick-row is in flight (one write at a time)', async () => {
    const withRow = { ...reimbursement, operations: [{ ...reimbursementOp, rowRef }] };
    serveOne(withRow);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    server.use(
      http.get('*/api/suggestions/:id/candidates', () =>
        HttpResponse.json({ adjusts: [{ opIndex: 0, tabKey: 'spending', candidates: [] }] }),
      ),
      http.post('*/api/suggestions/:id/pick-row', async () => {
        await gate;
        return HttpResponse.json({ ...withRow, version: 1 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => {
      expect(approve).toBeEnabled();
    });
    await user.type(screen.getByLabelText('Row number'), '300');
    await user.click(screen.getByRole('button', { name: 'Use row' }));
    await waitFor(() => {
      expect(approve).toBeDisabled();
    });
    expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
    expect(screen.getByLabelText('Price change')).toBeDisabled();
    release();
    expect(await screen.findByText('Row 300 picked.')).toBeInTheDocument();
  });
});

describe('lists for the strict picks', () => {
  it('says the lists failed to load, keeps Approve blocked, and loads them again on request', async () => {
    serveOne(suggestion());
    let fail = true;
    server.use(
      http.get('*/api/meta/tabs', () =>
        fail
          ? HttpResponse.json({ error: { code: 'internal', message: 'x' } }, { status: 500 })
          : HttpResponse.json(TABS),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByText('The category and method lists could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });
  });
});

describe('rejecting a failed publish', () => {
  it('names the rows already written, which rejecting does not undo', async () => {
    const failed = suggestion({
      kind: 'reimbursement',
      status: 'publish_failed',
      version: 4,
      publishError: 'row_moved',
      operations: [
        { type: 'append', tabKey: 'partner_spending', row: { ...purchaseRow, method: 'Venmo' } },
        { ...reimbursementOp, rowRef },
      ],
      opStatus: [
        { index: 0, state: 'done', rowNumber: 88 },
        // The adjust stopped mid-write (the server keeps `writing` on the failed op): maybe in the sheet.
        { index: 1, state: 'writing', rowNumber: 214 },
      ],
    });
    serveOne(failed, { publish_failed: [failed] });
    server.use(
      http.get('*/api/suggestions/:id/candidates', () =>
        HttpResponse.json({ adjusts: [{ opIndex: 1, tabKey: 'spending', candidates: [] }] }),
      ),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    const pane = await screen.findByRole('article', { name: 'Open suggestion' });
    await user.click(await within(pane).findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Already written, and staying in the sheet: Partner spending row 88.');
    expect(dialog).toHaveTextContent('Was being written when the publish stopped (check the sheet): Spending row 214.');
    expect(dialog).not.toHaveTextContent('Nothing is written to the sheet.');
  });

  it('says nothing is written when nothing was', async () => {
    serveOne(suggestion());
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Nothing is written to the sheet.');
  });
});

describe('a suggestion with no operations', () => {
  it('offers a row prefilled from the fallback draft, and approves it with the completed row', async () => {
    const fallback = suggestion({
      kind: 'fallback',
      operations: [],
      draft: { description: 'Bakery', priceCents: 1500, date: '2026-11-19' },
    });
    serveOne(fallback);
    const approvals: unknown[] = [];
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        approvals.push(await request.json());
        return HttpResponse.json({ ...fallback, status: 'published', version: 2 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: 'Add row' }));
    expect(screen.getByLabelText('Description')).toHaveValue('Bakery');
    expect(screen.getByLabelText('Price')).toHaveValue('15.00');

    await user.click(screen.getByRole('combobox', { name: 'Tab' }));
    await user.click(await screen.findByRole('option', { name: 'Spending' }));
    await user.click(screen.getByRole('combobox', { name: 'Category' }));
    await user.click(await screen.findByRole('option', { name: 'Groceries' }));
    await user.click(screen.getByRole('combobox', { name: 'Method' }));
    await user.click(await screen.findByRole('option', { name: 'Card B' }));
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));

    await waitFor(() => {
      expect(approvals).toEqual([
        {
          version: 0,
          operations: [
            {
              type: 'append',
              tabKey: 'spending',
              row: {
                date: '2026-11-19',
                description: 'Bakery',
                category: 'Groceries',
                method: 'Card B',
                priceCents: 1500,
              },
            },
          ],
        },
      ]);
    });
  });
});

describe('groceries Period (issue #43)', () => {
  const groceries = (period?: string) =>
    suggestion({
      operations: [
        {
          type: 'append',
          tabKey: 'spending',
          row: { ...purchaseRow, description: 'groceries', ...(period === undefined ? {} : { period }) },
        },
      ],
    });

  it('picks from Grocery stores tracked, with a way to type a store', async () => {
    serveOne(groceries("market & co's"));
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('combobox', { name: 'Period' }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
      'corner grocer',
      "market & co's",
      '+ Store not in list…',
    ]);
  });

  it('marks a store not exactly in the list as not tracked, and still lets it be approved', async () => {
    serveOne(groceries('Corner Grocer'));
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('combobox', { name: 'Period' })).toHaveTextContent('Corner Grocer(not tracked)');
    expect(screen.getByText('Not in Grocery stores tracked')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });
  });

  it('a blank store blocks Approve until one is picked', async () => {
    serveOne(groceries());
    const { user } = renderApp(`/suggestions/${ID1}`);
    const period = await screen.findByRole('combobox', { name: 'Period' });
    expect(screen.getByText('Pick the store: a groceries row needs one')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await user.click(period);
    await user.click(await screen.findByRole('option', { name: 'corner grocer' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeEnabled();
    });
  });

  it('a row with a blank store can still be saved (only Approve waits for the store)', async () => {
    const s = groceries();
    serveOne(s);
    const saves: unknown[] = [];
    server.use(
      http.patch('*/api/suggestions/:id', async ({ request }) => {
        saves.push(await request.json());
        return HttpResponse.json({ ...s, version: 1 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await screen.findByRole('combobox', { name: 'Period' });
    await user.clear(screen.getByRole('textbox', { name: 'Price' }));
    await user.type(screen.getByRole('textbox', { name: 'Price' }), '40');
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saves).toHaveLength(1);
    });
  });

  it('a typed store with a trailing space is the listed one, not "not tracked"', async () => {
    serveOne(groceries('corner grocer '));
    renderApp(`/suggestions/${ID1}`);
    const period = await screen.findByRole('combobox', { name: 'Period' });
    expect(period).toHaveTextContent('corner grocer');
    expect(period).not.toHaveTextContent('not tracked');
    expect(screen.queryByText('Not in Grocery stores tracked')).not.toBeInTheDocument();
  });

  it('offers recent Period options for the selected tab and allows a new value', async () => {
    serveOne(suggestion());
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('combobox', { name: 'Period' }));
    expect(await screen.findByRole('option', { name: 'Jan' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Nov' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(await screen.findByRole('combobox', { name: 'Tab' }));
    await user.click(await screen.findByRole('option', { name: 'Partner spending' }));
    await user.click(await screen.findByRole('combobox', { name: 'Period' }));
    expect(await screen.findByRole('option', { name: 'Nov' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Jan' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: '+ New period…' }));
    await user.type(await screen.findByRole('textbox', { name: 'Period' }), 'Feb');
    await user.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(await screen.findByRole('combobox', { name: 'Period' })).toHaveTextContent('Feb(new)');
  });

  it('keeps a current Period value that is not in the list', async () => {
    serveOne(
      suggestion({
        operations: [
          {
            type: 'append',
            tabKey: 'spending',
            row: { ...purchaseRow, period: 'Legacy' },
          },
        ],
      }),
    );
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('combobox', { name: 'Period' })).toHaveTextContent('Legacy(new)');
  });

  it('keeps groceries as a text field when its store list is off, even when tab Periods exist', async () => {
    server.use(
      http.get('*/api/meta/tabs', () =>
        HttpResponse.json({
          tabs: TABS.tabs.map((tab) => (tab.tabKey === 'spending' ? { ...tab, groceryStores: [] } : tab)),
        }),
      ),
    );
    serveOne(groceries());
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('textbox', { name: 'Period' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Period' })).not.toBeInTheDocument();
  });
});

describe('Description wraps but stays one line (issue #45)', () => {
  function serveAndCaptureSaves(s: Suggestion) {
    serveOne(s);
    const saves: unknown[] = [];
    server.use(
      http.patch('*/api/suggestions/:id', async ({ request }) => {
        saves.push(await request.json());
        return HttpResponse.json({ ...s, version: 1 });
      }),
    );
    return saves;
  }

  it('is a box that wraps; Enter adds no line break and pasted line breaks become spaces', async () => {
    const saves = serveAndCaptureSaves(suggestion());
    const { user } = renderApp(`/suggestions/${ID1}`);
    const description = await screen.findByRole('textbox', { name: 'Description' });
    expect(description.tagName).toBe('TEXTAREA');
    await user.clear(description);
    await user.type(description, 'Dinner{Enter}out');
    expect(description).toHaveValue('Dinnerout');
    await user.clear(description);
    await user.click(description);
    await user.paste('Dinner\nwith\r\npartner\rout');
    expect(description).toHaveValue('Dinner with partner out');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(saves).toHaveLength(1);
    });
    expect(JSON.stringify(saves[0])).toContain('"description":"Dinner with partner out"');
  });
});

describe('calcio Location (Stage 5c)', () => {
  const calcioRow = {
    date: '2026-11-19',
    durationMinutes: 45,
    location: 'Field B',
    priceCents: 0,
    notes: 'elders match',
  };
  const calcio = (location: string) =>
    suggestion({
      kind: 'calcio',
      operations: [{ type: 'append', tabKey: 'calcio', row: { ...calcioRow, location } }],
    });
  const approvalsOf = (s: Suggestion) => {
    const approvals: unknown[] = [];
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        approvals.push(await request.json());
        return HttpResponse.json({ ...s, status: 'published', version: 2 });
      }),
    );
    return approvals;
  };

  it("picks from the past year's venues, most recent first, with a way to add one", async () => {
    serveOne(calcio('Field B'));
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('combobox', { name: 'Location' }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
      'Field B',
      'Field A',
      '+ New location…',
    ]);
  });

  it('a new venue is typed in, and approved as typed', async () => {
    const s = calcio('Field B');
    serveOne(s);
    const approvals = approvalsOf(s);
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('combobox', { name: 'Location' }));
    await user.click(await screen.findByRole('option', { name: '+ New location…' }));
    await user.type(screen.getByRole('textbox', { name: 'Location' }), 'Pier 9');
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(approvals).toEqual([
        { version: 0, operations: [{ type: 'append', tabKey: 'calcio', row: { ...calcioRow, location: 'Pier 9' } }] },
      ]);
    });
  });

  it('removing a row does not pass its "+ New location…" text mode to the row taking its place (issue #39)', async () => {
    const op = { type: 'append', tabKey: 'calcio', row: calcioRow } as const;
    serveOne(suggestion({ kind: 'calcio', operations: [op, op] }));
    const { user } = renderApp(`/suggestions/${ID1}`);
    const first = await screen.findByRole('group', { name: 'Operation 1' });
    await user.click(within(first).getByRole('combobox', { name: 'Location' }));
    await user.click(await screen.findByRole('option', { name: '+ New location…' }));
    expect(within(first).getByRole('textbox', { name: 'Location' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove row 1' }));
    const left = screen.getByRole('group', { name: 'Operation 1' });
    expect(within(left).getByRole('combobox', { name: 'Location' })).toHaveTextContent(calcioRow.location);
    expect(within(left).queryByRole('textbox', { name: 'Location' })).not.toBeInTheDocument();
  });

  it('a value not in the list (the AI’s guess) shows as itself, marked new, and approves unchanged', async () => {
    const s = calcio('Field Z');
    serveOne(s);
    const approvals = approvalsOf(s);
    const { user } = renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('combobox', { name: 'Location' })).toHaveTextContent('Field Z');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(approvals).toEqual([{ version: 0 }]);
    });
  });

  it('Notes is a multi-line box, and what is typed there is approved', async () => {
    const s = calcio('Field B');
    serveOne(s);
    const approvals = approvalsOf(s);
    const { user } = renderApp(`/suggestions/${ID1}`);
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    expect(notes.tagName).toBe('TEXTAREA');
    await user.type(notes, ', scored twice');
    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(approvals).toEqual([
        {
          version: 0,
          operations: [
            { type: 'append', tabKey: 'calcio', row: { ...calcioRow, notes: 'elders match, scored twice' } },
          ],
        },
      ]);
    });
  });

  it('only Location offers a new value: Category, Method and Tab stay strict', async () => {
    serveOne(suggestion());
    const { user } = renderApp(`/suggestions/${ID1}`);
    for (const name of ['Category', 'Method', 'Tab']) {
      await user.click(await screen.findByRole('combobox', { name }));
      const options = (await screen.findAllByRole('option')).map((o) => o.textContent);
      expect(options.some((o) => o.includes('New'))).toBe(false);
      await user.keyboard('{Escape}');
    }
  });
});

describe('publish problems', () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it('lists a failed publish with its reason and retries it', async () => {
    const failed = suggestion({ status: 'publish_failed', version: 3, publishError: 'row_moved' });
    serveOne(failed, { publish_failed: [failed] });
    const retries: unknown[] = [];
    server.use(
      http.post('*/api/suggestions/:id/retry', async ({ request }) => {
        retries.push(await request.json());
        return HttpResponse.json({
          ...failed,
          status: 'published',
          version: 5,
          opStatus: [{ index: 0, state: 'done', rowNumber: 30 }],
        });
      }),
    );
    const { user } = renderApp();
    const strip = await screen.findByRole('region', { name: 'Publish problems' });
    expect(strip).toHaveTextContent('Pick the row again, then retry.');
    await user.click(within(strip).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Published: Spending row 30.')).toBeInTheDocument();
    expect(retries).toEqual([{ version: 3 }]);
  });

  it('offers Retry on a publishing suggestion only once its 2-minute lock has expired', async () => {
    const stuck = suggestion({ status: 'publishing', updatedAt: ago(3 * 60_000) });
    const fresh = suggestion({ id: ID2, status: 'publishing', updatedAt: ago(30_000) });
    serveOne(stuck, { publishing: [stuck, fresh] });
    renderApp();
    const strip = await screen.findByRole('region', { name: 'Publish problems' });
    const rows = within(strip).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent("didn't finish");
    expect(within(rows[0]!).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('Publishing now');
    expect(within(rows[1]!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});

describe('several rows from one suggestion (issue #39)', () => {
  const card = suggestion({
    parsedEvent: {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      amountCents: 4217,
      merchantRaw: 'CORNER GROCER',
      date: '2026-11-20',
    },
  });
  const row = (n: number) => screen.getByRole('group', { name: `Operation ${n}` });

  it('splits a purchase across both tabs: the new row needs a tab and price, and both rows are approved', async () => {
    serveOne(card);
    const approvals: unknown[] = [];
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        approvals.push(await request.json());
        return HttpResponse.json({ ...card, status: 'published', version: 2 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove row/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Rows total')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '+ Add row' }));
    const added = row(2);
    expect(within(added).getByLabelText('Description')).toHaveValue('Corner Grocer');
    expect(within(added).getByLabelText('Price')).toHaveValue('');
    expect(within(added).getByRole('combobox', { name: 'Tab' })).toHaveTextContent('Pick a tab');
    expect(screen.getByRole('button', { name: 'Approve with changes' })).toBeDisabled();
    expect(screen.getByLabelText('Rows total')).toHaveTextContent('Rows total … · email amount $42.17');

    await user.click(within(added).getByRole('combobox', { name: 'Tab' }));
    await user.click(await screen.findByRole('option', { name: 'Partner spending' }));
    // The copied method isn't one of this tab's: it must be picked again.
    expect(within(added).getByText(/“Card A” isn't in the list/)).toBeInTheDocument();
    await user.click(within(added).getByRole('combobox', { name: 'Method' }));
    await user.click(await screen.findByRole('option', { name: 'Card C' }));
    await user.type(within(added).getByLabelText('Price'), '20');
    // $42.17 + $20.00 doesn't match the email's $42.17: shown, but not a blocker.
    expect(screen.getByLabelText('Rows total')).toHaveTextContent('Rows total $62.17 · email amount $42.17');
    expect(screen.getByLabelText('Rows total')).toHaveClass('text-warning');
    await user.clear(within(row(1)).getByLabelText('Price'));
    await user.type(within(row(1)).getByLabelText('Price'), '22.17');
    expect(screen.getByLabelText('Rows total')).toHaveTextContent('Rows total $42.17 · email amount $42.17');
    expect(screen.getByLabelText('Rows total')).not.toHaveClass('text-warning');

    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(approvals).toEqual([
        {
          version: 0,
          operations: [
            { type: 'append', tabKey: 'spending', row: { ...purchaseRow, priceCents: 2217 } },
            {
              type: 'append',
              tabKey: 'partner_spending',
              row: { ...purchaseRow, method: 'Card C', priceCents: 2000 },
            },
          ],
        },
      ]);
    });
  });

  it('removes a row; the only row left has no Remove; Discard drops an added row', async () => {
    serveOne(card);
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: '+ Add row' }));
    await user.click(screen.getByRole('button', { name: '+ Add row' }));
    expect(screen.getAllByRole('button', { name: /Remove row/ })).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: 'Remove row 1' }));
    await user.click(screen.getByRole('button', { name: 'Remove row 1' }));
    expect(screen.queryByRole('group', { name: 'Operation 2' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove row/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '+ Add row' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('group', { name: 'Operation 2' })).not.toBeInTheDocument();
    expect(within(row(1)).getByLabelText('Description')).toHaveValue('Corner Grocer');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('never offers to remove a reimbursement, nor a row before one', async () => {
    serveOne(suggestion({ kind: 'reimbursement', operations: [reimbursementOp, purchaseOp] }));
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: '+ Add row' }));
    expect(within(row(1)).queryByRole('button', { name: /Remove row/ })).not.toBeInTheDocument();
    expect(within(row(2)).getByRole('button', { name: 'Remove row 2' })).toBeInTheDocument();
    expect(within(row(3)).getByRole('button', { name: 'Remove row 3' })).toBeInTheDocument();
    // A reimbursement has no single email amount to compare with.
    expect(screen.queryByLabelText('Rows total')).not.toBeInTheDocument();
  });

  it('a reader gets no Add or Remove, and a published suggestion none either', async () => {
    serveOne(card);
    server.use(http.get('*/api/me', () => HttpResponse.json({ email: 'you@example.com', permissions: ['read'] })));
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByLabelText('Description')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '+ Add row' })).not.toBeInTheDocument();
  });

  it('a published split shows its total but cannot change', async () => {
    const op2 = { type: 'append', tabKey: 'partner_spending', row: { ...purchaseRow, method: 'Card C' } } as const;
    serveOne(suggestion({ ...card, status: 'published', operations: [purchaseOp, op2] }), { published: [] });
    renderApp(`/suggestions/${ID1}`);
    expect(await screen.findByLabelText('Rows total')).toHaveTextContent('Rows total $84.34 · email amount $42.17');
    // Nothing can change any more, so no warning colour.
    expect(screen.getByLabelText('Rows total')).not.toHaveClass('text-warning');
    expect(screen.queryByRole('button', { name: '+ Add row' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove row/ })).not.toBeInTheDocument();
  });
});

describe('an MFA money row (issue #40)', () => {
  const card = suggestion({
    parsedEvent: {
      type: 'card_purchase',
      issuer: 'wellsfargo',
      amountCents: 4217,
      merchantRaw: 'CORNER GROCER',
      date: '2026-11-20',
    },
  });
  const row = (n: number) => screen.getByRole('group', { name: `Operation ${n}` });

  it('adds an MFA row, splits its price, leaves it out of the rows total, and approves both rows', async () => {
    serveOne(card);
    const approvals: unknown[] = [];
    server.use(
      http.post('*/api/suggestions/:id/approve', async ({ request }) => {
        approvals.push(await request.json());
        return HttpResponse.json({ ...card, status: 'published', version: 2 });
      }),
    );
    const { user } = renderApp(`/suggestions/${ID1}`);
    await user.click(await screen.findByRole('button', { name: '+ Add row' }));
    const added = row(2);
    await user.click(within(added).getByRole('combobox', { name: 'Tab' }));
    await user.click(await screen.findByRole('option', { name: 'MFA money' }));

    // Moved to MFA: the item, date and (from the row before) the price carry over; Who Paid is the default payer.
    expect(within(added).getByLabelText('Item')).toHaveValue('Corner Grocer');
    expect(within(added).getByLabelText('Price')).toHaveValue('42.17');
    expect(within(added).getByRole('combobox', { name: 'Who Paid' })).toHaveTextContent('First Last');
    // The owes fields are labelled with the configured headers.
    expect(within(added).getByLabelText('Partner Name owes First Last')).toHaveValue('');
    // An MFA row doesn't count toward the total: only one row is compared with the email.
    expect(screen.queryByLabelText('Rows total')).not.toBeInTheDocument();

    await user.click(within(added).getByRole('button', { name: 'Split price' }));
    expect(within(added).getByLabelText('Partner Name owes First Last')).toHaveValue('14.05');
    expect(within(added).getByLabelText('Friend One owes First Last')).toHaveValue('14.05');
    expect(within(added).getByLabelText('Partner Name owes Friend One')).toHaveValue('');

    // Split between two: untick one; only the other owes half.
    await user.click(within(added).getByRole('checkbox', { name: 'Partner Name' }));
    await user.click(within(added).getByRole('button', { name: 'Split price' }));
    expect(within(added).getByLabelText('Partner Name owes First Last')).toHaveValue('');
    expect(within(added).getByLabelText('Friend One owes First Last')).toHaveValue('21.08');
    await user.click(within(added).getByRole('checkbox', { name: 'Friend One' }));
    expect(within(added).getByRole('button', { name: 'Split price' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Approve with changes' }));
    await waitFor(() => {
      expect(approvals).toEqual([
        {
          version: 0,
          operations: [
            purchaseOp,
            {
              type: 'append',
              tabKey: 'mfa_money',
              row: {
                item: 'Corner Grocer',
                date: '2026-11-20',
                priceCents: 4217,
                whoPaid: 'First Last',
                owesCents: [null, 2108, null],
              },
            },
          ],
        },
      ]);
    });
  });
});
