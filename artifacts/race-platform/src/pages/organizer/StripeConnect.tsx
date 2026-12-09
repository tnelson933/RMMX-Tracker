import { useState, useEffect, useRef } from "react";
import { formatMoney } from "@/lib/money";
import { useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { CreditCard, CheckCircle2, AlertCircle, ExternalLink, Loader2, ArrowRight, Unlink, RefreshCw } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";
import { responseErrorMessage } from "@/lib/friendlyErrors";
import { CardReadersSection } from "@/components/payments/CardReaders";

function LinkifiedStripeError({ message }: { message: string }) {
  const parts = message.split(/(https?:\/\/[^\s]+)/g);

  return (
    <span>
      {parts.map((part, index) => {
        if (!part.startsWith("http://") && !part.startsWith("https://")) return part;

        const url = part.replace(/[),.;!?]+$/, "");
        const trailingPunctuation = part.slice(url.length);
        return (
          <span key={`${url}-${index}`}>
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium underline underline-offset-2 hover:opacity-80"
            >
              Open Stripe settings
            </a>
            {trailingPunctuation}
          </span>
        );
      })}
    </span>
  );
}

function useStripeConnectStatus() {
  return useQuery({
    queryKey: ["stripe-connect-status"],
    queryFn: async () => {
      const res = await fetch("/api/stripe/connect/status", { credentials: "include" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(responseErrorMessage(res.status, body));
      }
      return res.json() as Promise<{ connected: boolean; onboardingComplete: boolean; needsReconnect?: boolean; ownAccount?: boolean; switchPending?: boolean; stripeNeeds?: string[]; stripeNeedItems?: Array<{ label: string; hint: string }>; stripeVerifying?: string[]; accountId: string | null; email?: string | null; source?: string }>;
    },
    // Stripe onboarding opens in another tab (or, in RM Roost, the system
    // browser), so re-check whenever the organizer comes back to this window.
    refetchOnWindowFocus: "always",
  });
}

/**
 * The offline desktop app (RM Roost) runs this page against its local server,
 * which only reports status: Stripe setup has to happen on the website.
 */
function isDesktopOrOffline(source: string | undefined): boolean {
  if (typeof window === "undefined") return false;
  if (typeof (window as unknown as { electronAPI?: unknown }).electronAPI !== "undefined") return true;
  const host = window.location.hostname;
  if (host === "localhost" || host === "127.0.0.1") return true;
  // Only the local server tags its status response with a source.
  return source != null;
}

export default function StripeConnect() {
  const [location] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const [justConnected, setJustConnected] = useState(false);
  // Stripe sent the organizer straight back (expired link, or signed in to Stripe as someone else).
  const [bouncedBack, setBouncedBack] = useState(false);
  // Which "Click here to complete" link is opening Stripe.
  const [completing, setCompleting] = useState<string | null>(null);
  const [stripeEmail, setStripeEmail] = useState("");
  // Opened synchronously on the tap so phones don't block it as a popup.
  const dashboardWindow = useRef<Window | null>(null);

  const { data: status, isLoading, isError, error: statusError, isFetching, refetch } = useStripeConnectStatus();
  const offline = isDesktopOrOffline(status?.source);
  // RM Roost's service fee per card-paid registration, paid by the rider on top of the entry.
  const { data: feeData } = useQuery({
    queryKey: ["registration-fee"],
    enabled: !offline,
    queryFn: async () => {
      const res = await fetch("/api/stripe/registration-fee", { credentials: "include" });
      return res.ok ? (res.json() as Promise<{ cents: number | null }>) : { cents: null };
    },
  });
  const registrationFeeCents = feeData?.cents ?? 0;
  // Connecting, disconnecting and the Stripe dashboard are for the club organizer.
  const canManage = user?.role === "club_organizer" || user?.role === "super_admin";

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("connected") === "1") {
      setJustConnected(true);
      refetch();
      window.history.replaceState({}, "", window.location.pathname);
    }
    if (params.get("refresh") === "1") {
      setBouncedBack(true);
      refetch();
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);

  // Pre-fill email from user account once loaded
  useEffect(() => {
    if (user?.email && !stripeEmail) {
      setStripeEmail(user.email);
    }
  }, [user?.email]);

  const startMutation = useMutation({
    // switchAccount: move an older Express connection to the club's own Stripe account.
    // onlyMissing: Stripe's form opens at what it still needs ("Click here to complete").
    mutationFn: async (opts?: { switchAccount?: boolean; onlyMissing?: boolean }) => {
      const res = await fetch("/api/stripe/connect/start", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: stripeEmail.trim() || undefined, switchAccount: opts?.switchAccount === true, onlyMissing: opts?.onlyMissing === true }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? "Couldn't start Stripe Connect");
      }
      return res.json() as Promise<{ url: string }>;
    },
    onSuccess: (data) => {
      // Same tab: a window opened after an await is blocked on phones. Stripe
      // returns here (/payments) when setup is done.
      window.location.assign(data.url);
    },
    onError: (err: Error) => {
      setCompleting(null);
      const isConnectNotEnabled = err.message?.toLowerCase().includes("signed up for connect");
      toast({
        title: isConnectNotEnabled ? "Stripe Connect not enabled" : "Could not start Stripe Connect",
        description: isConnectNotEnabled
          ? (
              <span>
                Your Stripe account hasn&apos;t enabled Connect yet.{" "}
                <a
                  href="https://dashboard.stripe.com/connect"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-medium underline underline-offset-2 hover:opacity-80"
                >
                  Enable Stripe Connect
                </a>
                , then try again.
              </span>
            )
          : <LinkifiedStripeError message={err.message} />,
        variant: "destructive",
      });
    },
  });

  const dashboardMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/stripe/connect/dashboard-link", { credentials: "include" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? "Couldn't open dashboard");
      }
      return res.json() as Promise<{ url: string }>;
    },
    onSuccess: (data) => {
      const w = dashboardWindow.current;
      dashboardWindow.current = null;
      if (w && !w.closed) w.location.href = data.url;
      else window.location.assign(data.url);
    },
    onError: (err: Error) => {
      dashboardWindow.current?.close();
      dashboardWindow.current = null;
      toast({ title: "Couldn't open Stripe", description: <LinkifiedStripeError message={err.message} />, variant: "destructive" });
    },
  });

  const openDashboard = () => {
    // Open the tab during the tap itself, then point it at Stripe once the link arrives.
    dashboardWindow.current = window.open("about:blank", "_blank");
    dashboardMutation.mutate();
  };

  // Unfinished card payments blocking a disconnect, with links to void them.
  const [blockingCheckouts, setBlockingCheckouts] = useState<Array<{ eventId: number; eventName: string; raceClass: string; riderName: string }>>([]);
  const disconnectMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/stripe/connect", {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setBlockingCheckouts(Array.isArray(body?.openCheckouts) ? body.openCheckouts : []);
        throw new Error(body?.error ?? "Couldn't disconnect");
      }
      return res.json();
    },
    onSuccess: () => {
      setBlockingCheckouts([]);
      queryClient.invalidateQueries({ queryKey: ["stripe-connect-status"] });
      toast({ title: "Disconnected", description: "Your Stripe account has been disconnected." });
    },
    onError: (err: Error) => {
      toast({ title: "Can't disconnect yet", description: <LinkifiedStripeError message={err.message} />, variant: "destructive" });
    },
  });

  return (
    <div className="p-8 max-w-3xl mx-auto space-y-8">
      <div>
        <h1 className="text-4xl font-heading font-bold uppercase tracking-tight">Payments</h1>
        <p className="text-muted-foreground mt-1">
          Connect your Stripe account to collect entry fees from riders at registration.
        </p>
        {registrationFeeCents > 0 && (
          <p className="text-sm text-muted-foreground mt-2">
            Riders pay RM Roost's {formatMoney((registrationFeeCents / 100))} service fee on top of each registration paid by card,
            so you get your full entry price (less Stripe's processing fee). Cash and free entries have no fee, and the
            fee isn't returned when you refund.
          </p>
        )}
      </div>

      {offline && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            Stripe is set up on the RM Roost website, not in the desktop app. Sign in on the website
            and open Payments to connect, finish setup or open your Stripe dashboard. This page shows
            the status from your last sync.
          </AlertDescription>
        </Alert>
      )}

      {justConnected && status?.onboardingComplete && (
        <Alert className="border-green-500/30 bg-green-500/5">
          <CheckCircle2 className="h-4 w-4 text-green-600" />
          <AlertDescription className="text-green-700">
            Your Stripe account is connected and ready. You can now enable payment collection on events.
          </AlertDescription>
        </Alert>
      )}
      {justConnected && status?.connected && !status.onboardingComplete && (
        <Alert className="border-amber-500/30 bg-amber-500/5">
          <AlertCircle className="h-4 w-4 text-amber-600" />
          <AlertDescription className="text-amber-700">
            Stripe still needs a few details before your club can take payments and receive payouts.
          </AlertDescription>
        </Alert>
      )}

      {status?.needsReconnect && (
        <Alert className="border-destructive/30 bg-destructive/5">
          <AlertCircle className="h-4 w-4 text-destructive" />
          <AlertDescription className="text-destructive">
            Card payments aren't working: your club's saved Stripe account can't be reached (it was connected in test mode or under an
            older setup, or removed in Stripe). Connect Stripe again below to take card payments.
          </AlertDescription>
        </Alert>
      )}

      {isLoading ? (
        <Card>
          <CardContent className="flex items-center justify-center h-40">
            <Loader2 className="animate-spin text-muted-foreground" size={28} />
          </CardContent>
        </Card>
      ) : isError ? (
        <Card className="border-destructive/30">
          <CardContent className="flex flex-col items-center justify-center gap-3 py-10 text-center">
            <AlertCircle className="text-destructive" size={28} />
            <div>
              <p className="font-heading font-bold uppercase">Couldn&apos;t check your Stripe connection</p>
              <p className="text-sm text-muted-foreground mt-1">
                {statusError instanceof Error ? statusError.message : "The payment status request failed."}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => refetch()}
              disabled={isFetching}
              className="font-heading uppercase tracking-wider"
            >
              {isFetching ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <RefreshCw size={14} className="mr-1.5" />}
              Try Again
            </Button>
          </CardContent>
        </Card>
      ) : !status?.connected ? (
        <Card className="border-dashed">
          <CardHeader className="pb-2">
            <div className="flex items-center gap-3">
              <div className="bg-muted rounded-full p-3">
                <CreditCard size={24} className="text-muted-foreground" />
              </div>
              <div>
                <CardTitle className="font-heading uppercase">Connect with Stripe</CardTitle>
                <CardDescription>Accept payments directly to your bank account</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <ul className="text-sm text-muted-foreground space-y-2">
              <li className="flex items-center gap-2"><CheckCircle2 size={14} className="text-green-500 shrink-0" /> Collect entry fees at registration</li>
              <li className="flex items-center gap-2"><CheckCircle2 size={14} className="text-green-500 shrink-0" /> Funds deposited directly to your bank</li>
              <li className="flex items-center gap-2"><CheckCircle2 size={14} className="text-green-500 shrink-0" /> Stripe handles card processing &amp; compliance</li>
              <li className="flex items-center gap-2"><CheckCircle2 size={14} className="text-green-500 shrink-0" /> Full payout history and reporting in Stripe dashboard</li>
            </ul>
            {offline ? null : !canManage ? (
              <p className="text-sm text-muted-foreground">Ask your club organizer to connect Stripe.</p>
            ) : (<>
            <div className="space-y-1.5 pt-1">
              <Label htmlFor="stripe-email" className="text-sm font-medium">
                Stripe account email
              </Label>
              <Input
                id="stripe-email"
                type="email" autoComplete="email"
                placeholder="you@example.com"
                value={stripeEmail}
                onChange={(e) => setStripeEmail(e.target.value)}
                className="max-w-sm"
              />
              <p className="text-xs text-muted-foreground">
                This becomes your club's Stripe login, so use your club's own email (not someone else's Stripe login).
                If it already has a Stripe account, you'll be asked to sign in to it.
              </p>
            </div>
            <Button
              onClick={() => startMutation.mutate(undefined)}
              disabled={startMutation.isPending}
              className="font-heading uppercase tracking-wider"
              size="lg"
            >
              {startMutation.isPending ? (
                <><Loader2 size={16} className="mr-2 animate-spin" /> Connecting...</>
              ) : (
                <><CreditCard size={16} className="mr-2" /> Connect with Stripe <ArrowRight size={16} className="ml-2" /></>
              )}
            </Button>
            </>)}
          </CardContent>
        </Card>
      ) : (
        <Card className={status.onboardingComplete ? "border-green-500/30" : "border-amber-500/30"}>
          <CardHeader className="pb-2">
            <div className="flex items-center gap-3">
              <div className={status.onboardingComplete ? "bg-green-500/10 rounded-full p-3" : "bg-amber-500/10 rounded-full p-3"}>
                {status.onboardingComplete
                  ? <CheckCircle2 size={24} className="text-green-600" />
                  : <AlertCircle size={24} className="text-amber-600" />}
              </div>
              <div>
                <CardTitle className="font-heading uppercase flex items-center gap-2">
                  {status.onboardingComplete ? "Stripe Connected" : "Stripe Setup Incomplete"}
                  {status.onboardingComplete
                    ? <Badge className="bg-green-500/15 text-green-700 border-green-500/30 text-xs normal-case font-normal">Active</Badge>
                    : <Badge className="bg-amber-500/15 text-amber-700 border-amber-500/30 text-xs normal-case font-normal">Setup incomplete</Badge>}
                </CardTitle>
                <CardDescription>
                  {status.onboardingComplete
                    ? "Payment collection is enabled for your club"
                    : "Riders can't pay online until Stripe setup is finished"}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Connected account email */}
            <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-4 py-3">
              <div className="flex items-center gap-3 min-w-0">
                <CreditCard size={16} className="text-muted-foreground shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide leading-none mb-0.5">Connected account</p>
                  <p className="text-sm font-medium truncate">{status?.email ?? "Stripe account"}</p>
                </div>
              </div>
              {!offline && canManage && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="ghost" size="sm" className="text-muted-foreground shrink-0 ml-4">
                    <Unlink size={14} className="mr-1" /> Disconnect
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Disconnect Stripe Account?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Disconnecting will disable payment collection for your events. Any existing registrations with payments won't be affected.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => disconnectMutation.mutate()}
                      className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                      Disconnect
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              )}
            </div>

            {bouncedBack && !status?.onboardingComplete && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <span className="space-y-1">
                  <span className="block font-semibold">Stripe sent you back before setup finished.</span>
                  <span className="block">
                    Setup links work once and expire after a few minutes, so click <strong>Click here to complete</strong> again.
                    If it brings you straight back again, your browser is signed in to Stripe as someone else:
                    open <a href="https://dashboard.stripe.com" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Stripe</a> and sign out from the account menu at the top right (or use a private window),
                    then try again and sign in{status?.email ? <> as <strong>{status.email}</strong></> : " with your club's Stripe login"}.
                    If that email isn't your club's, disconnect below and connect again with the club's own email.
                  </span>
                </span>
              </div>
            )}

            {!status?.onboardingComplete && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-amber-700">
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <span className="space-y-1">
                  <span className="block">
                    Your Stripe account setup isn't fully complete.{" "}
                    {offline ? "Finish setup on the RM Roost website to take payments and receive payouts."
                      : canManage ? <><button onClick={() => startMutation.mutate(status.switchPending ? { switchAccount: true } : undefined)} className="underline underline-offset-2 font-medium hover:opacity-80">Finish setup</button> to take payments and receive payouts.</>
                      : "Ask your club organizer to finish setup."}
                  </span>
                  {(status.stripeNeedItems?.length ?? 0) > 0 ? (
                    <span className="block">
                      <strong>Stripe still needs:</strong>
                      <span className="mt-1.5 block space-y-1.5">
                        {status.stripeNeedItems!.map(item => (
                          <span key={item.label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded border border-amber-500/20 bg-background/60 px-3 py-2">
                            <span className="min-w-0">
                              <span className="block font-medium text-foreground">{item.label}</span>
                              <span className="block text-xs text-muted-foreground">{item.hint}</span>
                            </span>
                            {!offline && canManage && (
                              <button
                                disabled={startMutation.isPending}
                                onClick={() => {
                                  setCompleting(item.label);
                                  startMutation.mutate({ switchAccount: status.switchPending, onlyMissing: true });
                                }}
                                className="shrink-0 inline-flex items-center gap-1 font-semibold text-primary underline underline-offset-2 hover:opacity-80 disabled:opacity-60"
                              >
                                {completing === item.label && startMutation.isPending && <Loader2 size={12} className="animate-spin" />}
                                Click here to complete
                              </button>
                            )}
                          </span>
                        ))}
                      </span>
                      {!offline && canManage && (
                        <span className="mt-1.5 block text-xs text-muted-foreground">
                          Each link opens Stripe's secure form at what's still missing. Stripe doesn't let RM Roost open one item on its own, so you may see the others there too.
                        </span>
                      )}
                    </span>
                  ) : (status.stripeNeeds?.length ?? 0) > 0 && (
                    <span className="block"><strong>Stripe still needs:</strong> {status.stripeNeeds!.join(", ")}.</span>
                  )}
                  {(status.stripeVerifying?.length ?? 0) > 0 && (
                    <span className="block"><strong>Stripe is checking:</strong> {status.stripeVerifying!.join(", ")}. This usually takes a few minutes; nothing to do.</span>
                  )}
                </span>
              </div>
            )}

            {status.onboardingComplete && (
              <p className="text-sm text-muted-foreground">
                Payment collection is active. On any event, open the edit form and check <strong>Collect Payments</strong> to charge riders an entry fee at registration.
                {status.ownAccount && <> Payments go straight to your club's own Stripe account, and Stripe's fees are billed to it.</>}
              </p>
            )}

            {blockingCheckouts.length > 0 && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm space-y-2">
                <p className="font-semibold text-amber-800">Can't disconnect yet: unfinished card payments</p>
                <p className="text-muted-foreground">
                  These riders started paying by card in the last 24 hours and didn't finish. If it was a test, or the rider won't finish,
                  open the event's Registrations tab, click the red <strong>X</strong> at the end of the rider's row (Void this registration) and confirm.
                  Then click Disconnect again. Otherwise wait until they pay or the checkout expires (within 24 hours).
                </p>
                <ul className="space-y-1">
                  {blockingCheckouts.map((c, i) => (
                    <li key={i}>
                      <strong>{c.riderName}</strong> ({c.raceClass}), {c.eventName}:{" "}
                      <a href={`/events/${c.eventId}/registrations`} className="text-primary underline underline-offset-2">open Registrations</a>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Older connections: move to the club's own Stripe account (charged directly, own fees and dashboard). */}
            {status.connected && !status.ownAccount && !offline && canManage && (
              <div className="flex flex-wrap items-start gap-3 rounded-md border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
                <AlertCircle size={15} className="mt-0.5 shrink-0 text-primary" />
                <div className="flex-1 min-w-[14rem] space-y-1">
                  <p className="font-semibold">{status.switchPending ? "Finish switching to your own Stripe account" : "Switch to your own Stripe account"}</p>
                  <p className="text-muted-foreground">
                    {status.switchPending
                      ? `Your new account's setup isn't finished.${(status.stripeNeeds?.length ?? 0) > 0 ? ` Stripe still needs: ${status.stripeNeeds!.join(", ")}.` : ""}${(status.stripeVerifying?.length ?? 0) > 0 ? ` Stripe is checking: ${status.stripeVerifying!.join(", ")}.` : ""} Until it's done, payments keep going to your current account.`
                      : "Your club gets its own full Stripe account: payments go straight to it, with its own dashboard and fees. Needed for card readers. Your current account keeps working until the new one is set up."}
                  </p>
                </div>
                {!status.switchPending && (
                  <div className="w-full space-y-1">
                    <Label htmlFor="switch-email" className="text-xs font-medium">Club's Stripe login email</Label>
                    <Input id="switch-email" type="email" autoComplete="email" value={stripeEmail} onChange={e => setStripeEmail(e.target.value)} className="h-8 max-w-sm bg-background" placeholder="club@example.com" />
                    <p className="text-xs text-muted-foreground">Use your club's own email. It becomes the new account's Stripe login.</p>
                  </div>
                )}
                <Button size="sm" onClick={() => startMutation.mutate({ switchAccount: true })} disabled={startMutation.isPending} className="font-heading uppercase tracking-wider">
                  {startMutation.isPending ? <Loader2 size={14} className="animate-spin" /> : status.switchPending ? "Finish setup" : "Switch account"}
                </Button>
              </div>
            )}
            {!offline && canManage && (
            <Button
              onClick={openDashboard}
              disabled={dashboardMutation.isPending}
              variant="outline"
              className="font-heading uppercase tracking-wider"
            >
              {dashboardMutation.isPending ? (
                <><Loader2 size={16} className="mr-2 animate-spin" /> Loading...</>
              ) : (
                <><ExternalLink size={16} className="mr-2" /> Open Stripe Dashboard</>
              )}
            </Button>
            )}
          </CardContent>
        </Card>
      )}

      {/* In-person card payments at check-in (optional; the club's own Stripe account) */}
      {!offline && canManage && (
        <CardReadersSection
          blocked={
            !status?.connected ? "Connect Stripe above first. Card readers take payments into your club's own Stripe account."
            : !status.ownAccount ? "Your club is on an older Stripe connection. Use Switch account above to move to your club's own Stripe account, then add readers here."
            : !status.onboardingComplete ? "Finish your club's Stripe setup above first (see what Stripe still needs). Readers can be added as soon as it's done."
            : null
          }
        />
      )}

      <Card className="bg-muted/30">
        <CardContent className="pt-6">
          <h3 className="font-heading font-semibold uppercase tracking-wide text-sm mb-3">How it works</h3>
          <div className="grid gap-4 sm:grid-cols-2 text-sm text-muted-foreground">
            <div className="space-y-1">
              <div className="font-medium text-foreground">1. Connect your club's Stripe</div>
              <div>
                Click <strong>Connect with Stripe</strong> and complete Stripe's setup: your business details and the bank account for payouts.
                It creates your club's own Stripe account, or links one you already have. Use your club's own email; it becomes your Stripe login.
              </div>
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">2. Turn on payments per event</div>
              <div>
                In an event's settings, check <strong>Collect Payments</strong> and set the entry fee. Transponder rentals, RM TrackR sales and
                other items use the same account.
              </div>
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">3. Take payments</div>
              <div>
                Riders pay by card when they register online, right on the RM Roost page. At check-in, staff take cash or a card: typed in the page,
                paid on the rider's phone, or on a card reader (below).
              </div>
            </div>
            <div className="space-y-1">
              <div className="font-medium text-foreground">4. Get paid</div>
              <div>
                Payments go straight to your club's Stripe account and pay out to your bank on Stripe's schedule. Stripe's processing fees come
                out of each payment; RM Roost takes no cut. Refunds, disputes and payouts are in your Stripe dashboard.
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
