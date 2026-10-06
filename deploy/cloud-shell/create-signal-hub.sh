#!/bin/bash
# create-signal-hub.sh - create the hardened always-free Signal hub VM.
# Run in Google Cloud Shell (shell.cloud.google.com), signed in as Anthony:
#
#   bash create-signal-hub.sh
#
# Creates, or checks if already there (safe to re-run):
#   1. project lv-signal-hub (override: PROJECT_ID=...), linked to the billing
#      account you pick (it asks), plus a $1 budget alert to your email
#   2. APIs: Compute, Vision, IAP, Cloud Storage, Billing Budgets
#   3. a custom network that accepts nothing from the internet except SSH
#      from Google's IAP range 35.235.240.0/20 (the default network and its
#      open SSH/RDP/ICMP rules are removed from this project)
#   4. service account signal-hub@ with only: Service Usage Consumer (to call
#      Cloud Vision) and Storage Object Creator on the backup bucket
#   5. a us-west1 backup bucket (private, 90-day delete rule)
#   6. the VM: e2-micro, us-west1-b, 20 GB pd-standard (inside the free tier;
#      a "balanced" disk would bill), Debian 13, Shielded VM, OS Login with
#      2-step verification, no project-wide SSH keys, deletion protection
#   7. copies provision.sh to the VM if it sits next to this script
#
# Prints what it does, never prints a secret, stops on the first error.

set -euo pipefail
PROJECT_ID="${PROJECT_ID:-lv-signal-hub}"
REGION=us-west1
ZONE=us-west1-b
VM=signal-hub
NET=signal-hub-net
SA_NAME=signal-hub
BUCKET="${BUCKET:-${PROJECT_ID}-backups}"
OSLOGIN_2FA="${OSLOGIN_2FA:-TRUE}"
HERE="$(cd "$(dirname "$0")" && pwd)"

say() { echo; echo "== $*"; }
exists() { "$@" >/dev/null 2>&1; }

say "1. project $PROJECT_ID"
if exists gcloud projects describe "$PROJECT_ID"; then
  echo "   already exists"
else
  if ! gcloud projects create "$PROJECT_ID" --name="LV Signal Hub"; then
    echo "The project id $PROJECT_ID is taken (ids are global). Re-run with another, for example:"
    echo "   PROJECT_ID=lv-signal-hub-$(( RANDOM % 900 + 100 )) bash create-signal-hub.sh"
    exit 1
  fi
fi
gcloud config set project "$PROJECT_ID" >/dev/null

BILLING_NOW="$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingAccountName)' 2>/dev/null || true)"
if [ -z "$BILLING_NOW" ]; then
  echo "   Your billing accounts:"
  gcloud billing accounts list --format='table(name.basename():label=ACCOUNT_ID, displayName, open)'
  read -r -p "   Paste the ACCOUNT_ID to use (the same one the old VM's project uses): " BA
  gcloud billing projects link "$PROJECT_ID" --billing-account="$BA" >/dev/null
  BILLING_NOW="billingAccounts/$BA"
fi
BA_ID="${BILLING_NOW##*/}"
echo "   billing: linked ($BA_ID)"

say "2. APIs"
gcloud services enable compute.googleapis.com vision.googleapis.com iap.googleapis.com \
  storage.googleapis.com billingbudgets.googleapis.com oslogin.googleapis.com >/dev/null
echo "   enabled"

say "   \$1 budget alert"
if gcloud billing budgets list --billing-account="$BA_ID" --format='value(displayName)' 2>/dev/null | grep -qx "lv-signal-hub 1 USD"; then
  echo "   already exists"
else
  if gcloud billing budgets create --billing-account="$BA_ID" --display-name="lv-signal-hub 1 USD" \
      --budget-amount=1USD --filter-projects="projects/$PROJECT_ID" \
      --threshold-rule=percent=0.5 --threshold-rule=percent=1.0 --threshold-rule=percent=1.0,basis=forecasted-spend >/dev/null; then
    echo "   created (emails go to the billing account's admins)"
  else
    echo "   WARNING: could not create the budget here. Create it in the console instead:"
    echo "   Billing > Budgets & alerts > Create budget: name 'lv-signal-hub 1 USD', project $PROJECT_ID, amount 1 USD."
  fi
fi

say "3. network: nothing in except SSH through IAP"
exists gcloud compute networks describe "$NET" || \
  gcloud compute networks create "$NET" --subnet-mode=custom >/dev/null
exists gcloud compute networks subnets describe "$NET-$REGION" --region="$REGION" || \
  gcloud compute networks subnets create "$NET-$REGION" --network="$NET" --region="$REGION" --range=10.20.0.0/24 >/dev/null
exists gcloud compute firewall-rules describe "$NET-allow-iap-ssh" || \
  gcloud compute firewall-rules create "$NET-allow-iap-ssh" --network="$NET" --direction=INGRESS --priority=1000 \
    --action=ALLOW --rules=tcp:22 --source-ranges=35.235.240.0/20 >/dev/null
exists gcloud compute firewall-rules describe "$NET-deny-all-ingress" || \
  gcloud compute firewall-rules create "$NET-deny-all-ingress" --network="$NET" --direction=INGRESS --priority=65000 \
    --action=DENY --rules=all --source-ranges=0.0.0.0/0 >/dev/null
for r in default-allow-ssh default-allow-rdp default-allow-icmp default-allow-internal; do
  if exists gcloud compute firewall-rules describe "$r"; then gcloud compute firewall-rules delete "$r" --quiet >/dev/null; echo "   removed $r"; fi
done
if exists gcloud compute networks describe default; then gcloud compute networks delete default --quiet >/dev/null; echo "   removed the default network"; fi
gcloud compute project-info add-metadata --metadata=enable-oslogin=TRUE,enable-oslogin-2fa="$OSLOGIN_2FA" >/dev/null
echo "   firewall: allow tcp:22 from 35.235.240.0/20 only; OS Login on (2-step: $OSLOGIN_2FA)"

say "4. service account $SA_NAME (least privilege)"
SA="$SA_NAME@$PROJECT_ID.iam.gserviceaccount.com"
exists gcloud iam service-accounts describe "$SA" || \
  gcloud iam service-accounts create "$SA_NAME" --display-name="Signal hub VM" >/dev/null
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$SA" \
  --role=roles/serviceusage.serviceUsageConsumer --condition=None >/dev/null
echo "   roles: Service Usage Consumer (Cloud Vision calls)"

say "5. backup bucket gs://$BUCKET"
if ! exists gcloud storage buckets describe "gs://$BUCKET"; then
  gcloud storage buckets create "gs://$BUCKET" --location="$REGION" --default-storage-class=STANDARD \
    --uniform-bucket-level-access --public-access-prevention >/dev/null
fi
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":90}}]}' > /tmp/signal-hub-lifecycle.json
gcloud storage buckets update "gs://$BUCKET" --lifecycle-file=/tmp/signal-hub-lifecycle.json >/dev/null
rm -f /tmp/signal-hub-lifecycle.json
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$SA" \
  --role=roles/storage.objectCreator >/dev/null
echo "   private, us-west1, objects deleted after 90 days; the VM may only create objects"

say "6. VM $VM (e2-micro, $ZONE, 20 GB pd-standard, Debian 13, Shielded VM)"
if exists gcloud compute instances describe "$VM" --zone="$ZONE"; then
  echo "   already exists"
else
  gcloud compute instances create "$VM" --zone="$ZONE" --machine-type=e2-micro \
    --network="$NET" --subnet="$NET-$REGION" \
    --image-family=debian-13 --image-project=debian-cloud \
    --boot-disk-type=pd-standard --boot-disk-size=20GB --boot-disk-auto-delete \
    --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
    --service-account="$SA" --scopes=cloud-platform \
    --metadata=enable-oslogin=TRUE,enable-oslogin-2fa="$OSLOGIN_2FA",block-project-ssh-keys=TRUE,backup-bucket="$BUCKET" \
    --deletion-protection >/dev/null
  echo "   created"
fi
gcloud compute instances describe "$VM" --zone="$ZONE" \
  --format='table(name, machineType.basename(), status, disks[0].diskSizeGb, networkInterfaces[0].accessConfigs[0].natIP:label=EXTERNAL_IP)'
DISK_TYPE="$(gcloud compute disks describe "$VM" --zone="$ZONE" --format='value(type.basename())')"
[ "$DISK_TYPE" = "pd-standard" ] && echo "   disk type pd-standard: OK (free tier)" || echo "   WARNING: disk type is $DISK_TYPE, which is NOT free. Tell the lead."

say "7. copy provision.sh to the VM"
if [ -f "$HERE/provision.sh" ] || [ -f "$HERE/../provision.sh" ]; then
  P="$HERE/provision.sh"; [ -f "$P" ] || P="$HERE/../provision.sh"
  echo "   (first SSH can take a minute while OS Login sets up your account)"
  gcloud compute scp --zone="$ZONE" --tunnel-through-iap "$P" "$VM:~/provision.sh"
  echo "   copied to your home directory on the VM"
else
  echo "   provision.sh not found next to this script; upload it to Cloud Shell and run:"
  echo "   gcloud compute scp --zone=$ZONE --tunnel-through-iap provision.sh $VM:~/provision.sh"
fi

echo
echo "Done. Connect with:"
echo "   gcloud compute ssh $VM --zone=$ZONE --tunnel-through-iap --project=$PROJECT_ID"
