<script>
  // offline emergency support - checks if the student has internet,
  // and if this page has been saved on their phone so it opens without internet
  let online = $state(true);
  let savedOffline = $state(false);

  $effect(() => {
    online = navigator.onLine;

    const goOnline = () => (online = true);
    const goOffline = () => (online = false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);

    // once the service worker is ready, the page is saved on the phone
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then(() => (savedOffline = true));
    }

    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  });
</script>

<main class="page">
  <a href="/">← Back</a>

  <h1>Need help now?</h1>

  <p>
    If someone is in immediate danger,
    call emergency services.
  </p>

  {#if !online}
    <p class="status offline" role="status">
      You're offline. These numbers still work, tapping a button
      calls or texts straight from your phone.
    </p>
  {:else if savedOffline}
    <p class="status saved" role="status">
      ✓ This page is saved on your phone, so it still opens with no internet.
    </p>
  {/if}

  <section class="card">
    <h2>Emergency services</h2>
    <p>For life-threatening emergencies.</p>

    <a class="primary-button" href="tel:999">
      Call 999
    </a>
  </section>

  <section class="card">
    <h2>NHS 111</h2>
    <p>
      For urgent medical help when it is
      not a life-threatening emergency.
    </p>

    <a class="primary-button" href="tel:111">
      Call 111
    </a>
  </section>

  <section class="card">
    <h2>Samaritans</h2>
    <p>
      Free, 24/7, someone to talk to
      if you're struggling.
    </p>

    <a class="primary-button" href="tel:116123">
      Call 116 123
    </a>
  </section>

  <section class="card">
    <h2>Shout</h2>
    <p>
      Free, 24/7 text support if you
      don't feel able to talk. Text SHOUT.
    </p>

    <a class="primary-button" href="sms:85258">
      Text 85258
    </a>
  </section>

  <section class="card">
    <h2>University support</h2>
    <p>
      Northumbria's Ask4Help team can put you in touch with
      wellbeing and mental health support.
    </p>

    <a class="primary-button" href="tel:01912274646">
      Call 0191 227 4646
    </a>

    <a class="primary-button" href="mailto:as.counsellingandmentalhealth@northumbria.ac.uk">
      Email wellbeing team
    </a>

    <p class="note">
      This isn't an emergency service. If you're in danger, call 999.
    </p>
  </section>

  <a href="/home">Return to Home</a>
</main>

<style>
  .status {
    padding: 12px 16px;
    border-radius: 12px;
    font-weight: 600;
  }

  .offline {
    background: #f6c453;
    color: #1f1f1f;
  }

  .saved {
    background: #fbf7f0;
    color: #3d3a8c;
    border: 1px solid #3d3a8c;
  }

  .card .primary-button + .primary-button {
    margin-top: 8px;
  }

  .note {
    font-size: 0.9rem;
    margin-top: 12px;
  }
</style>