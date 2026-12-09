import { PUBLIC_APP_NAME } from '@budget-helper/contracts';
import { SIGN_IN_PATH } from '../../api/client';
import { Logo } from '../../components/logo';
import { Button } from '../../components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../../components/ui/card';

/** Shown whenever there's no valid session (never redirects by itself, so it can't loop). */
export function LoginPage() {
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="items-center text-center">
          <Logo className="size-20 rounded-lg" />
          {/* Always the public name: nobody is signed in here (issue #46). */}
          <CardTitle>{PUBLIC_APP_NAME}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-muted-foreground text-sm">
            Sign in with an allowlisted Google account to review suggestions.
          </p>
          <Button asChild>
            <a href={SIGN_IN_PATH}>Sign in with Google</a>
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}
