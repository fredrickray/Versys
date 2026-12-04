# TestFlight / APNs (Instacloud)

iOS builds register **native APNs device tokens** (not FCM). Set these on the **api** (and worker if it sends pushes) service:

```
APNS_ENABLED=true
APNS_KEY_ID=FQTZ69JWWR
APNS_TEAM_ID=P6YA592CLG
APNS_BUNDLE_ID=com.versys.app
APNS_PRODUCTION=true
APNS_KEY_P8=<paste AuthKey_FQTZ69JWWR.p8 with \n for newlines>
```

External TestFlight login (fixed OTP, no SMS):

```
DEMO_OTP_PHONES=+2348099990001
DEMO_OTP_CODE=246810
```

After changing variables, redeploy/restart, then verify API boots with a log line like `APNs ready (team=P6YA592CLG …)`.

Never commit the `.p8` file; keep it in Instacloud secrets / local `secrets/` (gitignored).
