/**
 * The fields of one operation, generated from its tab (ARCHITECTURE §7 "form generated from the tab schema"):
 * spending tabs get Date · Description · Category · Method · Price · Period (the A–F columns), calcio gets
 * Date · Duration · Location · Price · Notes · Period. Category and Method are strict picks from `GET /meta/tabs`;
 * a `groceries` row's Period picks from "Grocery stores tracked" or takes a store typed by hand (issue #43);
 * Location picks from the past year's venues there, or takes a new one ("New location…", Stage 5c). The MFA money
 * tab (issue #40) gets Item · Date · Price · Who Paid · its three owes columns · notes, with "Split price".
 */
import { samePerson, TabKey, type MfaPeople, type TabMeta } from '@budget-helper/contracts';
import { isGroceries } from '@budget-helper/domain';
import { useState } from 'react';
import { useMfaPeople, useTabLabels } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { formatCents, formatDate } from '../../format';
import { PickField, TextAreaField, TextField, WrappingTextField } from './fields';
import {
  changeTab,
  choicesFor,
  periodIsStorePick,
  pickOptions,
  splitFields,
  tabOf,
  type CalcioFields,
  type FieldErrors,
  type MfaFields,
  type OpDraft,
  type SpendingFields,
} from './form-model';

interface Props {
  index: number;
  draft: OpDraft;
  errors: FieldErrors;
  tabs: readonly TabMeta[] | undefined;
  disabled: boolean;
  onChange: (d: OpDraft) => void;
  /** Shown as "Remove row" when the row may be removed (`canRemoveRow`). */
  onRemove?: () => void;
  /** The price a row moved to the MFA tab takes if it has none (`priceBefore`). */
  priceBefore?: string;
}

const TAB_KEYS = TabKey.options;

export function OperationFields({ index, draft, errors, tabs, disabled, onChange, onRemove, priceBefore }: Props) {
  const tab = tabOf(draft);
  const choices = choicesFor(tabs, draft.type === 'append-spending' ? draft.tabKey : tab);
  const labels = useTabLabels();
  const mfaPeople = useMfaPeople();
  const title =
    draft.type === 'adjust' ? `Reimbursement · ${labels[draft.tabKey]}` : `New row${tab ? ` · ${labels[tab]}` : ''}`;
  return (
    <fieldset className="rounded-lg border p-3" aria-label={`Operation ${index + 1}`}>
      <legend className="px-1 text-sm font-medium">{title}</legend>
      {onRemove ? (
        <div className="-mt-1 mb-2 flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive h-7"
            disabled={disabled}
            aria-label={`Remove row ${index + 1}`}
            onClick={onRemove}
          >
            Remove row
          </Button>
        </div>
      ) : null}
      {draft.type === 'adjust' ? (
        <AdjustFields draft={draft} errors={errors} disabled={disabled} onChange={onChange} />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <PickField
            label="Tab"
            value={tab ?? ''}
            options={TAB_KEYS}
            labels={labels}
            placeholder="Pick a tab"
            error={errors['tab']}
            disabled={disabled}
            onChange={(v) => {
              const next = TabKey.safeParse(v);
              if (next.success) {
                onChange(changeTab(draft, next.data, { defaultPayer: mfaPeople?.defaultPayer, price: priceBefore }));
              }
            }}
          />
          {draft.type === 'append-mfa' ? (
            <MfaInputs
              fields={draft.fields}
              errors={errors}
              disabled={disabled}
              people={mfaPeople}
              onChange={(fields) => {
                onChange({ ...draft, fields });
              }}
            />
          ) : draft.type === 'append-calcio' ? (
            <CalcioInputs
              fields={draft.fields}
              errors={errors}
              disabled={disabled}
              locations={tabs?.find((t) => t.tabKey === 'calcio')?.locations ?? []}
              onChange={(fields) => {
                onChange({ ...draft, fields });
              }}
            />
          ) : (
            <SpendingInputs
              fields={draft.fields}
              errors={errors}
              disabled={disabled || draft.tabKey === null}
              categories={choices.categories}
              methods={choices.methods}
              groceryStores={choices.groceryStores ?? []}
              periods={choices.periods}
              onChange={(fields) => {
                onChange({ ...draft, fields });
              }}
            />
          )}
        </div>
      )}
    </fieldset>
  );
}

function SpendingInputs({
  fields: f,
  errors,
  disabled,
  categories,
  methods,
  groceryStores,
  periods,
  onChange,
}: {
  fields: SpendingFields;
  errors: FieldErrors;
  disabled: boolean;
  categories: readonly string[];
  methods: readonly string[];
  groceryStores: readonly string[];
  periods: readonly string[];
  onChange: (f: SpendingFields) => void;
}) {
  const storePick = periodIsStorePick(f.description, { categories, methods, groceryStores, periods });
  const periodPick = !isGroceries(f.description) && periods.length > 0;
  const untracked = storePick && f.period.trim() !== '' && !groceryStores.includes(f.period.trim());
  const set = (k: keyof SpendingFields) => (v: string) => {
    onChange({ ...f, [k]: v });
  };
  return (
    <>
      <TextField
        label="Date"
        type="date"
        value={f.date}
        error={errors['date']}
        disabled={disabled}
        onChange={set('date')}
      />
      <WrappingTextField
        label="Description"
        value={f.description}
        error={errors['description']}
        disabled={disabled}
        className="sm:col-span-2 lg:col-span-1"
        onChange={set('description')}
      />
      <PickField
        label="Category"
        value={f.category}
        options={pickOptions(categories, f.category)}
        placeholder="Pick a category"
        error={errors['category']}
        disabled={disabled}
        onChange={set('category')}
      />
      <PickField
        label="Method"
        value={f.method}
        options={pickOptions(methods, f.method)}
        placeholder="Pick a method"
        error={errors['method']}
        disabled={disabled}
        onChange={set('method')}
      />
      <TextField
        label="Price"
        inputMode="decimal"
        placeholder="12.34"
        value={f.price}
        error={errors['price']}
        disabled={disabled}
        onChange={set('price')}
      />
      {storePick ? (
        // A `groceries` row (issue #43): the "Grocery stores tracked" names, or a store typed by hand, marked.
        <PickField
          label="Period"
          value={f.period}
          options={groceryStores}
          placeholder="Pick the store"
          allowNew="Store not in list…"
          newMark="not tracked"
          {...(untracked ? { hint: 'Not in Grocery stores tracked' } : {})}
          error={errors['period']}
          disabled={disabled}
          onChange={set('period')}
        />
      ) : periodPick ? (
        <PickField
          label="Period"
          value={f.period}
          options={periods}
          placeholder="Pick a period"
          allowNew="New period…"
          error={errors['period']}
          disabled={disabled}
          onChange={set('period')}
        />
      ) : (
        <TextField
          label="Period"
          placeholder={isGroceries(f.description) ? 'The store' : '(optional)'}
          value={f.period}
          error={errors['period']}
          disabled={disabled}
          onChange={set('period')}
        />
      )}
    </>
  );
}

function CalcioInputs({
  fields: f,
  errors,
  disabled,
  locations,
  onChange,
}: {
  fields: CalcioFields;
  errors: FieldErrors;
  disabled: boolean;
  /** The past year's venues, most recently used first (`GET /meta/tabs`). */
  locations: readonly string[];
  onChange: (f: CalcioFields) => void;
}) {
  const set = (k: keyof CalcioFields) => (v: string) => {
    onChange({ ...f, [k]: v });
  };
  return (
    <>
      <TextField
        label="Date"
        type="date"
        value={f.date}
        error={errors['date']}
        disabled={disabled}
        onChange={set('date')}
      />
      <TextField
        label="Duration (minutes)"
        inputMode="numeric"
        value={f.duration}
        error={errors['duration']}
        disabled={disabled}
        onChange={set('duration')}
      />
      <PickField
        label="Location"
        value={f.location}
        options={locations}
        placeholder="Pick a location"
        allowNew="New location…"
        error={errors['location']}
        disabled={disabled}
        onChange={set('location')}
      />
      <TextField
        label="Price"
        inputMode="decimal"
        value={f.price}
        error={errors['price']}
        disabled={disabled}
        onChange={set('price')}
      />
      <TextAreaField
        label="Notes"
        value={f.notes}
        error={errors['notes']}
        disabled={disabled}
        className="sm:col-span-2 lg:col-span-3"
        onChange={set('notes')}
      />
      <TextField
        label="Period"
        placeholder="(optional)"
        value={f.period}
        error={errors['period']}
        disabled={disabled}
        onChange={set('period')}
      />
    </>
  );
}

function MfaInputs({
  fields: f,
  errors,
  disabled,
  people,
  onChange,
}: {
  fields: MfaFields;
  errors: FieldErrors;
  disabled: boolean;
  /** From the sync status; `undefined` while it loads (then the owes fields have generic labels and no split). */
  people: MfaPeople | undefined;
  onChange: (f: MfaFields) => void;
}) {
  const set = (k: 'item' | 'date' | 'price' | 'whoPaid' | 'notes') => (v: string) => {
    onChange({ ...f, [k]: v });
  };
  const setOwes = (i: number) => (v: string) => {
    onChange({ ...f, owes: f.owes.map((o, j) => (j === i ? v : o)) as MfaFields['owes'] });
  };
  return (
    <>
      <WrappingTextField
        label="Item"
        value={f.item}
        error={errors['item']}
        disabled={disabled}
        className="sm:col-span-2 lg:col-span-1"
        onChange={set('item')}
      />
      <TextField
        label="Date"
        type="date"
        value={f.date}
        error={errors['date']}
        disabled={disabled}
        onChange={set('date')}
      />
      <TextField
        label="Price"
        inputMode="decimal"
        placeholder="12.34"
        value={f.price}
        error={errors['price']}
        disabled={disabled}
        onChange={set('price')}
      />
      <PickField
        label="Who Paid"
        value={f.whoPaid}
        options={people?.people ?? []}
        placeholder="Pick who paid"
        allowNew="Someone else…"
        error={errors['whoPaid']}
        disabled={disabled}
        onChange={set('whoPaid')}
      />
      {f.owes.map((value, i) => (
        <TextField
          key={i}
          label={people?.columns[i]?.header ?? `Owes ${i + 1}`}
          inputMode="decimal"
          placeholder="(blank)"
          value={value}
          error={errors[`owes${i}`]}
          disabled={disabled}
          onChange={setOwes(i)}
        />
      ))}
      <TextField
        label="notes"
        placeholder="(optional)"
        value={f.notes}
        error={errors['notes']}
        disabled={disabled}
        onChange={set('notes')}
      />
      {people ? <SplitControl fields={f} people={people} disabled={disabled} onChange={onChange} /> : null}
    </>
  );
}

/**
 * "Split price" (issue #40): tick who shares the cost (everyone by default), then fill the owes columns from the price
 * and Who Paid (`mfaSplit`: equal shares rounded down to the cent, the payer absorbs the rest). Overwrites the three
 * owes fields; Discard undoes it like any edit. Disabled until the price is an amount, Who Paid is one of the three
 * and at least two people including someone other than the payer are ticked.
 */
function SplitControl({
  fields,
  people,
  disabled,
  onChange,
}: {
  fields: MfaFields;
  people: MfaPeople;
  disabled: boolean;
  onChange: (f: MfaFields) => void;
}) {
  const [between, setBetween] = useState<readonly string[]>(people.people);
  const split = splitFields(fields, people, between);
  const payerKnown = people.people.some((p) => samePerson(p, fields.whoPaid));
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 sm:col-span-2 lg:col-span-3">
      <span className="text-sm font-medium">Split between</span>
      {people.people.map((p) => (
        <label key={p} className="flex items-center gap-1.5 text-sm">
          <input
            type="checkbox"
            className="accent-primary size-4"
            checked={between.includes(p)}
            disabled={disabled}
            onChange={(e) => {
              const checked = e.target.checked;
              setBetween((b) => (checked ? [...b, p] : b.filter((x) => x !== p)));
            }}
          />
          {p}
        </label>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || split === undefined}
        onClick={() => {
          if (split) onChange(split);
        }}
      >
        Split price
      </Button>
      {!payerKnown && fields.whoPaid.trim() !== '' ? (
        <span className="text-muted-foreground text-xs">Split works when Who Paid is one of the three.</span>
      ) : null}
    </div>
  );
}

function AdjustFields({
  draft,
  errors,
  disabled,
  onChange,
}: {
  draft: Extract<OpDraft, { type: 'adjust' }>;
  errors: FieldErrors;
  disabled: boolean;
  onChange: (d: OpDraft) => void;
}) {
  const ref = draft.rowRef;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="text-sm">
        <div className="font-medium">Original row</div>
        <div className="text-muted-foreground mt-1" data-testid="picked-row">
          {ref
            ? `Row ${ref.rowNumber}: ${formatDate(ref.expected.date)} · ${ref.expected.description} · ${formatCents(ref.expected.priceCents)}`
            : 'Not picked yet (below)'}
        </div>
      </div>
      <TextField
        label="Price change"
        inputMode="decimal"
        value={draft.delta}
        error={errors['delta']}
        hint="Negative lowers the row’s price."
        disabled={disabled}
        onChange={(delta) => {
          onChange({ ...draft, delta });
        }}
      />
    </div>
  );
}
