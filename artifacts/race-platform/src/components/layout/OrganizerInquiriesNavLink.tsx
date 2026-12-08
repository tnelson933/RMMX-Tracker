import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Inbox } from "lucide-react";

/**
 * Super-admin sidebar link to /admin/organizer-inquiries, with a count of New
 * inquiries. Render it only for super admins (the count route is super admin only).
 */
export function OrganizerInquiriesNavLink({ onClick }: { onClick?: () => void }) {
  const [location] = useLocation();
  const active = location.startsWith("/admin/organizer-inquiries");
  const { data } = useQuery<{ newCount: number }>({
    queryKey: ["organizer-inquiries-new-count"],
    queryFn: async () => {
      const res = await fetch("/api/admin/organizer-inquiries/new-count", { credentials: "include", cache: "no-store" });
      if (!res.ok) return { newCount: 0 };
      return res.json();
    },
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
  const n = data?.newCount ?? 0;
  return (
    <Link
      href="/admin/organizer-inquiries"
      onClick={onClick}
      className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
        active
          ? "bg-sidebar-primary text-sidebar-primary-foreground"
          : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
      }`}
    >
      <Inbox size={18} />
      <span className="flex-1">Organizer Inquiries</span>
      {n > 0 && (
        <span className={`min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold flex items-center justify-center ${active ? "bg-white text-primary" : "bg-primary text-white"}`} aria-label={`${n} new`}>
          {n > 99 ? "99+" : n}
        </span>
      )}
    </Link>
  );
}
