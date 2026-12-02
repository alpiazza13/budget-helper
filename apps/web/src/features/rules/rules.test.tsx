// Rules: everyone reads the text and its versions (D4); admins save, with a check that nobody saved meanwhile.
import { MAX_RULES_BYTES, type ParsingRules } from '@budget-helper/contracts';
import { fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../test/render';
import { ME, server } from '../../test/server';

const v1: ParsingRules = {
  ruleset: 'default',
  version: 1,
  text: 'Groceries: put the store name in Period.',
  createdBy: 'admin@example.com',
  createdAt: '2026-11-01T10:00:00.000Z',
  active: true,
};

function serve(opts: { admin: boolean; activeOnSaveCheck?: ParsingRules }) {
  const puts: unknown[] = [];
  let gets = 0;
  server.use(
    http.get('*/api/me', () =>
      HttpResponse.json({ ...ME, permissions: opts.admin ? ['read', 'write', 'admin'] : ['read', 'write'] }),
    ),
    // The first read loads the screen; later ones are the save's "did it change?" check.
    http.get('*/api/rules', () => {
      gets++;
      return HttpResponse.json({ rules: gets > 1 && opts.activeOnSaveCheck ? opts.activeOnSaveCheck : v1 });
    }),
    http.get('*/api/rules/versions', () => HttpResponse.json({ versions: [v1] })),
    http.put('*/api/rules', async ({ request }) => {
      const body = (await request.json()) as { text: string };
      puts.push(body);
      return HttpResponse.json({ ...v1, version: 2, text: body.text, createdBy: ME.email });
    }),
  );
  return puts;
}

describe('Rules', () => {
  it('is read-only without admin, with the version list', async () => {
    serve({ admin: false });
    const { user } = renderApp('/rules');
    const text = await screen.findByLabelText('Rules text');
    expect(text).toHaveValue(v1.text);
    expect(text).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /Save/ })).not.toBeInTheDocument();
    expect(screen.getByText('Only an admin can change the rules.')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: /Version 1/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Version 1' });
    expect(within(dialog).getByText(v1.text)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Copy into editor' })).not.toBeInTheDocument();
  });

  it('draws the rules box and the versions on the card surface (issue #24)', async () => {
    serve({ admin: true });
    renderApp('/rules');
    expect(await screen.findByLabelText('Rules text')).toHaveClass('bg-card');
    expect(await screen.findByRole('button', { name: /Version 1/ })).toHaveClass(
      'bg-card',
      'shadow-sm',
      'hover:bg-accent',
    );
  });

  it('saves a new version for an admin', async () => {
    const puts = serve({ admin: true });
    const { user } = renderApp('/rules');
    const text = await screen.findByLabelText('Rules text');
    await user.type(text, ' Subway: weekly range.');
    await user.click(screen.getByRole('button', { name: 'Save as new version' }));
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument();
    expect(puts).toEqual([{ text: `${v1.text} Subway: weekly range.` }]);
  });

  it('asks before replacing a version someone saved meanwhile', async () => {
    const newer = { ...v1, version: 2, text: 'Someone else’s rules', createdBy: 'other@example.com' };
    const puts = serve({ admin: true, activeOnSaveCheck: newer });
    const { user } = renderApp('/rules');
    await user.type(await screen.findByLabelText('Rules text'), ' Mine.');
    await user.click(screen.getByRole('button', { name: 'Save as new version' }));
    const dialog = await screen.findByRole('dialog', { name: 'The rules changed since you opened them' });
    expect(within(dialog).getByText(/other@example.com saved version 2/)).toBeInTheDocument();
    expect(puts).toEqual([]);
    // The text typed is still there while deciding.
    expect(screen.getByLabelText('Rules text')).toHaveValue(`${v1.text} Mine.`);
    await user.click(within(dialog).getByRole('button', { name: 'Save mine anyway' }));
    expect(await screen.findByText('Saved as version 2.')).toBeInTheDocument();
    expect(puts).toEqual([{ text: `${v1.text} Mine.` }]);
  });

  it('refuses to save text over the size limit', async () => {
    serve({ admin: true });
    renderApp('/rules');
    const text = await screen.findByLabelText('Rules text');
    fireEvent.change(text, { target: { value: 'x'.repeat(MAX_RULES_BYTES + 1) } });
    expect(screen.getByText(/too long to save/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as new version' })).toBeDisabled();
  });
});
