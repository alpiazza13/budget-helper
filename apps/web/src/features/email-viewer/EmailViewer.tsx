/**
 * The raw email behind a suggestion or a Needs attention entry (ARCHITECTURE §7, DESIGN §13): the HTML in a fully
 * sandboxed iframe (`srcdoc.ts`), the plain text, and the stored headers. Each part is fetched when its tab opens.
 */
import { RawFormat } from '@budget-helper/contracts';
import { useMemo, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { describeError } from '../../api/messages';
import { useRawEmail } from '../../api/queries';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { ResizableBox } from './ResizableBox';
import { emailSrcdoc } from './srcdoc';

export function EmailViewer({ messageId }: { messageId: string }) {
  const [picked, setPicked] = useState<RawFormat | undefined>(undefined);
  const html = useRawEmail(messageId, 'html', true);
  // A text-only email opens on its text instead of an empty HTML tab, until the user picks a tab.
  const tab = picked ?? (html.isSuccess && html.data === null ? 'text' : 'html');

  return (
    <Tabs
      value={tab}
      onValueChange={(v) => {
        setPicked(RawFormat.parse(v));
      }}
    >
      <TabsList aria-label="Email view">
        <TabsTrigger value="html">HTML</TabsTrigger>
        <TabsTrigger value="text">Text</TabsTrigger>
        <TabsTrigger value="headers">Headers</TabsTrigger>
      </TabsList>
      <TabsContent value="html">
        <Part query={html} missing="This email has no HTML part. See the Text tab.">
          {(content) => <HtmlFrame html={content} />}
        </Part>
      </TabsContent>
      <TabsContent value="text">
        <TextPart messageId={messageId} />
      </TabsContent>
      <TabsContent value="headers">
        <HeadersPart messageId={messageId} />
      </TabsContent>
    </Tabs>
  );
}

function HtmlFrame({ html }: { html: string }) {
  const srcdoc = useMemo(() => emailSrcdoc(html), [html]);
  return (
    // An empty `sandbox`: no scripts, an opaque origin, no forms, popups or navigation of the app (DESIGN §13).
    <ResizableBox label="email">
      <iframe
        title="Email (HTML)"
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
        className="h-full w-full rounded-md border bg-white"
      />
    </ResizableBox>
  );
}

function TextPart({ messageId }: { messageId: string }) {
  const text = useRawEmail(messageId, 'text', true);
  return (
    <Part query={text} missing="This email has no plain-text part. See the HTML tab.">
      {(content) => (
        <ResizableBox label="email" fit>
          <pre className="bg-muted/40 min-h-0 overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap">
            {content}
          </pre>
        </ResizableBox>
      )}
    </Part>
  );
}

/** What sync stores in `headers.json` (decoded From/To/Subject/Date, thread ID, labels); read leniently. */
const StoredHeaders = z.record(z.string(), z.unknown());

const HEADER_LABEL: Record<string, string> = {
  from: 'From',
  to: 'To',
  subject: 'Subject',
  date: 'Date',
  internalDate: 'Received',
  labelIds: 'Labels',
  threadId: 'Thread ID',
  id: 'Message ID',
};

function headerValue(key: string, value: unknown): string {
  if (key === 'internalDate' && typeof value === 'number') return new Date(value).toLocaleString();
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function HeadersPart({ messageId }: { messageId: string }) {
  const raw = useRawEmail(messageId, 'headers', true);
  return (
    <Part query={raw} missing="No headers were stored for this email.">
      {(content) => {
        let parsed: z.infer<typeof StoredHeaders> | undefined;
        try {
          const r = StoredHeaders.safeParse(JSON.parse(content));
          parsed = r.success ? r.data : undefined;
        } catch {
          parsed = undefined;
        }
        if (parsed === undefined) return <p className="text-destructive text-sm">The stored headers can’t be read.</p>;
        return (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            {Object.entries(parsed).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-foreground">{HEADER_LABEL[k] ?? k}</dt>
                <dd className="break-all">{headerValue(k, v)}</dd>
              </div>
            ))}
          </dl>
        );
      }}
    </Part>
  );
}

function Part({
  query,
  missing,
  children,
}: {
  query: { isPending: boolean; isError: boolean; error: unknown; data: string | null | undefined };
  missing: string;
  children: (content: string) => ReactNode;
}) {
  if (query.isPending) return <p className="text-muted-foreground text-sm">Loading…</p>;
  if (query.isError) return <p className="text-destructive text-sm">{describeError(query.error)}</p>;
  if (query.data === null || query.data === undefined)
    return <p className="text-muted-foreground text-sm">{missing}</p>;
  return <>{children(query.data)}</>;
}
