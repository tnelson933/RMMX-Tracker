import { useState } from "react";
import { TableRowsSkeleton } from "@/components/PageSkeleton";
import { useListRfidTags, useAssignRfid, useListRiders, useListEvents, getListRfidTagsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tag, Plus, Search, CheckCircle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/contexts/AuthContext";

export default function RfidManagement() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  
  const [search, setSearch] = useState("");
  const [isAssignOpen, setIsAssignOpen] = useState(false);
  const [riderIdStr, setRiderIdStr] = useState("");
  const [rfidInput, setRfidInput] = useState("");
  const [filterEventId, setFilterEventId] = useState<string>("all");

  // Super-admin sees all events; organizers and staff see their own club's
  const { user } = useAuth();
  const sessionClubId = user?.role === "super_admin" ? undefined : user?.clubId ?? undefined;
  const { data: events } = useListEvents({ clubId: sessionClubId }, { query: {} as any });
  const hasEventFilter = filterEventId !== "all";
  // Events don't pick a timing technology (RM TrackR loops and RFID readers can
  // time the same event), so choose which kind of tag to look at here.
  // RM TrackR first, as everywhere; RFID stickers are the second choice.
  const [kind, setKind] = useState<"rfid" | "transponder">("transponder");
  const isActiveTransponder = kind === "transponder";
  const isRfid = kind === "rfid";
  // Transponders are assigned per event (on the registration).
  const needsEventPick = isActiveTransponder && !hasEventFilter;
  const activeAssignmentParams = filterEventId !== "all" && isActiveTransponder
    ? { eventId: Number(filterEventId), assignmentType: "active_transponder" as const }
    : undefined;
  const { data: rfidTags, isLoading } = useListRfidTags(activeAssignmentParams);
  const { data: riders } = useListRiders({}, { query: { enabled: isAssignOpen } as any });

  const assignMutation = useAssignRfid();

  const transponderLabel = isActiveTransponder ? "RM TrackR Transponder #" : isRfid ? "RFID Tag #" : "Transponder #";
  const assignLabel = isActiveTransponder ? "Assign Transponder" : isRfid ? "Assign RFID Tag" : "Assign Transponder";
  const assignDialogTitle = isActiveTransponder ? "Assign RM TrackR Transponder" : isRfid ? "Assign RFID Tag" : "Assign Transponder";
  const scanLabel = isActiveTransponder ? "Enter Transponder Number" : isRfid ? "Scan or Enter Tag Number" : "Enter Tag / Transponder Number";
  const placeholder = isActiveTransponder ? "e.g. 12345" : isRfid ? "e.g. 1A2B3C4D" : "e.g. 1A2B3C4D or 12345";
  const emptyLabel = needsEventPick ? "Pick an event to see its transponders" : isActiveTransponder ? "No transponders assigned yet" : isRfid ? "No RFID tags assigned yet" : "No transponders assigned yet";
  const successLabel = isActiveTransponder ? "Transponder assigned successfully" : isRfid ? "RFID tag assigned successfully" : "Transponder assigned successfully";
  const pageTitle = isActiveTransponder ? "RM TrackR Transponder Management" : isRfid ? "RFID Management" : "Transponder Management";
  const pageDesc = isActiveTransponder ? "Track and assign active transponder numbers to riders." : isRfid ? "Track and assign RFID tags to riders." : "Track and assign timing transponders to riders.";

  const handleAssign = () => {
    if (!riderIdStr || !rfidInput) return;
    
    assignMutation.mutate({
      data: {
        riderId: parseInt(riderIdStr),
        rfidNumber: rfidInput,
        ...(isActiveTransponder ? {
          eventId: Number(filterEventId),
          assignmentType: "active_transponder" as const,
        } : {}),
      }
    }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListRfidTagsQueryKey() });
        setIsAssignOpen(false);
        setRiderIdStr("");
        setRfidInput("");
        toast({ title: successLabel });
      },
      onError: (err) => {
        toast({ title: "Assignment failed", description: err.message, variant: "destructive" });
      }
    });
  };

  const filteredTags = (needsEventPick ? [] : rfidTags ?? []).filter(t => {
    const matchesSearch =
      t.rfidNumber.toLowerCase().includes(search.toLowerCase()) ||
      (t.riderName && t.riderName.toLowerCase().includes(search.toLowerCase()));
    const matchesEvent =
      filterEventId === "all" || (t as any).eventId?.toString() === filterEventId;
    return matchesSearch && matchesEvent;
  });

  return (
    <div className="p-8 max-w-6xl mx-auto space-y-8">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-4xl font-heading font-bold uppercase tracking-tight flex items-center gap-3">
            <Tag className="text-primary" size={32} /> {pageTitle}
          </h1>
          <p className="text-muted-foreground mt-1">{pageDesc}</p>
        </div>
        
        <Dialog open={isAssignOpen} onOpenChange={setIsAssignOpen}>
          <DialogTrigger asChild>
            <Button className="font-heading uppercase tracking-wider h-12 px-6" disabled={needsEventPick} title={needsEventPick ? "Pick an event first" : undefined}>
              <Plus size={16} className="mr-2" /> {assignLabel}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="font-heading uppercase text-xl">{assignDialogTitle}</DialogTitle>
            </DialogHeader>
            <div className="space-y-6 py-4">
              <div className="space-y-2">
                <label className="text-sm font-medium uppercase tracking-wider text-muted-foreground">Select Rider</label>
                <Select value={riderIdStr} onValueChange={setRiderIdStr}>
                  <SelectTrigger className="h-12"><SelectValue placeholder="Search/Select Rider..." /></SelectTrigger>
                  <SelectContent>
                    {riders?.map(r => (
                      <SelectItem key={r.id} value={r.id.toString()}>
                        {r.firstName} {r.lastName} {r.bibNumber ? `(Bib: ${r.bibNumber})` : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium uppercase tracking-wider text-muted-foreground">{scanLabel}</label>
                <Input 
                  value={rfidInput} 
                  onChange={e => setRfidInput(e.target.value)} 
                  placeholder={placeholder}
                  className="font-mono text-lg h-12"
                  autoFocus
                />
              </div>
              <Button 
                onClick={handleAssign} 
                disabled={assignMutation.isPending || !riderIdStr || !rfidInput} 
                className="w-full h-12 font-heading uppercase text-lg tracking-wider mt-2"
              >
                {assignMutation.isPending ? "Assigning..." : isActiveTransponder ? "Link Transponder" : "Link RFID Tag"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      <Card className="border-sidebar-border overflow-hidden">
        <div className="p-4 bg-muted/30 border-b flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
          <div className="flex flex-col sm:flex-row gap-3 w-full sm:max-w-3xl">
            <div className="flex rounded-md border overflow-hidden shrink-0 h-10" role="group" aria-label="Tag type">
              {([["transponder", "RM TrackR"], ["rfid", "RFID Stickers"]] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setKind(value)}
                  aria-pressed={kind === value}
                  className={`px-3 text-xs font-heading font-bold uppercase tracking-wider ${kind === value ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-muted"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={18} />
              <Input 
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search transponders or riders..." 
                className="pl-10 h-10"
              />
            </div>
            <Select value={filterEventId} onValueChange={setFilterEventId}>
              <SelectTrigger className="h-10 w-full sm:w-56">
                <SelectValue placeholder="All events" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All events</SelectItem>
                {events?.map(e => (
                  <SelectItem key={e.id} value={e.id.toString()}>
                    {e.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="text-sm font-bold text-muted-foreground uppercase tracking-wider shrink-0">
            {filteredTags.length} Active
          </div>
        </div>
        
        <Table>
          <TableHeader className="bg-sidebar text-sidebar-foreground">
            <TableRow className="hover:bg-sidebar">
              <TableHead className="w-1/3 text-sidebar-foreground/80 font-heading font-bold uppercase tracking-wider py-4">{transponderLabel}</TableHead>
              <TableHead className="text-sidebar-foreground/80 font-heading font-bold uppercase tracking-wider py-4">Assigned To</TableHead>
              <TableHead className="w-48 text-right text-sidebar-foreground/80 font-heading font-bold uppercase tracking-wider py-4">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRowsSkeleton rows={6} cols={3} />
            ) : filteredTags.length > 0 ? (
              filteredTags.map((tag, i) => (
                <TableRow key={i} className="hover:bg-muted/50 transition-colors">
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Tag size={16} className="text-muted-foreground/50" />
                      <span className="font-mono font-bold text-lg bg-muted px-2 py-1 rounded border inline-block">{tag.rfidNumber}</span>
                    </div>
                  </TableCell>
                  <TableCell>
                    {tag.riderName ? (
                      <span className="font-bold text-lg">{tag.riderName}</span>
                    ) : (
                      <span className="text-muted-foreground italic">Unassigned</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider bg-secondary/10 text-secondary border border-secondary/20">
                      <CheckCircle size={14} /> Active
                    </span>
                  </TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={3} className="text-center py-16 text-muted-foreground">
                  <Tag size={48} className="mx-auto opacity-20 mb-4" />
                  <p className="text-lg font-medium">{emptyLabel}</p>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}
