#!/bin/bash
# delete-old-vm.sh - retire the unused July VM in project gen-lang-client-0688468603.
#
# RUN ONLY AFTER BOTH:
#   a) Anthony has unlinked the "WM Preaching Poll" device in Signal
#      (phone: Settings > Linked devices), so its keys are dead, and
#   b) the lead has confirmed it in the chat.
# The VM never ran anything (the preaching poll was never switched on); its code
# is on GitHub. Deleting it frees the one always-free e2-micro for the new hub.
#
#   bash delete-old-vm.sh            shows what exists and what would be removed
#   bash delete-old-vm.sh --delete   asks you to type the VM name, then deletes the
#                                    VM, its disk(s), any reserved static IP, and the
#                                    default network's open SSH / RDP / ICMP rules
set -euo pipefail
PROJECT=gen-lang-client-0688468603
VM="${OLD_VM:-instance-20260709-073235}"

echo "== project $PROJECT"
gcloud compute instances list --project="$PROJECT" --format='table(name, zone.basename(), machineType.basename(), status)'
ZONE="$(gcloud compute instances list --project="$PROJECT" --filter="name=$VM" --format='value(zone.basename())')"
if [ -z "$ZONE" ]; then echo "VM $VM not found (already deleted?)"; else echo "VM $VM is in $ZONE"; fi
echo "== disks";        gcloud compute disks list --project="$PROJECT" --format='table(name, zone.basename(), type.basename(), sizeGb, users.basename())'
echo "== static IPs";   gcloud compute addresses list --project="$PROJECT" --format='table(name, region.basename(), address, status)'
echo "== open firewall rules"; gcloud compute firewall-rules list --project="$PROJECT" --filter="name~^default-allow-(ssh|rdp|icmp)$" --format='table(name, sourceRanges.list(), allowed[].map().firewall_rule().list())'

if [ "${1:-}" != "--delete" ]; then
  echo; echo "Nothing deleted. When the old device is unlinked and the lead has confirmed: bash delete-old-vm.sh --delete"
  exit 0
fi

read -r -p "Type the VM name ($VM) to delete it permanently: " CONFIRM
[ "$CONFIRM" = "$VM" ] || { echo "Did not match; nothing deleted."; exit 1; }

if [ -n "$ZONE" ]; then
  gcloud compute instances update "$VM" --zone="$ZONE" --project="$PROJECT" --no-deletion-protection >/dev/null 2>&1 || true
  # --delete-disks=all removes the boot disk (and with it the old Signal device keys).
  gcloud compute instances delete "$VM" --zone="$ZONE" --project="$PROJECT" --delete-disks=all --quiet
  echo "deleted VM $VM and its disks"
fi
for d in $(gcloud compute disks list --project="$PROJECT" --filter="-users:*" --format='value(name,zone.basename())' | tr '\t' ':'); do
  echo "unattached disk left: ${d%%:*} (${d##*:}); delete it with: gcloud compute disks delete ${d%%:*} --zone=${d##*:} --project=$PROJECT"
done
for a in $(gcloud compute addresses list --project="$PROJECT" --filter="status=RESERVED" --format='value(name,region.basename())' | tr '\t' ':'); do
  gcloud compute addresses delete "${a%%:*}" --region="${a##*:}" --project="$PROJECT" --quiet && echo "released unused static IP ${a%%:*}"
done
for r in default-allow-ssh default-allow-rdp default-allow-icmp; do
  if gcloud compute firewall-rules describe "$r" --project="$PROJECT" >/dev/null 2>&1; then
    gcloud compute firewall-rules delete "$r" --project="$PROJECT" --quiet && echo "removed firewall rule $r"
  fi
done
echo "Old VM retired."
