/**
 * Dashboard shell: the owner check, the sidebar, the ⌘K menu and the centered content column.
 */
import { requireOwner } from "@/lib/auth";
import { AppSidebar } from "@/components/app-sidebar";
import { CommandMenu } from "@/components/command-menu";

/** Renders the shell around every dashboard page. */
export default async function DashboardLayout({ children }: LayoutProps<"/">) {
  const { user } = await requireOwner();
  return (
    <div className="flex min-h-screen">
      <AppSidebar email={user.email ?? ""} />
      <CommandMenu />
      <main className="flex-1 min-w-0 pb-20 md:pb-0">
        <div className="mx-auto w-full max-w-[1280px] px-4 py-5 md:px-8 md:py-6">{children}</div>
      </main>
    </div>
  );
}
