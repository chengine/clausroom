// The home page: sends people who are already signed in to their rooms, hands on sign-in
// links that were made for this address, and turns the sample questions into a small chat.
(function () {
  var hash = new URLSearchParams(location.hash.slice(1));
  if (['i', 's', 'r', 'm', 'e'].some((key) => hash.has(key))) {
    location.replace('/join' + location.hash);
    return;
  }
  try {
    var signedIn = localStorage.getItem('clausroom.session_token');
    if (signedIn) {
      location.replace('/app' + location.search);
      return;
    }
  } catch (e) {
    /* storage unavailable: stay here */
  }

  var log = document.getElementById('sample-log');
  var questions = document.getElementById('sample-questions');
  var form = document.getElementById('sample-form');

  function say(text, who) {
    var bubble = document.createElement('p');
    bubble.className = 'bubble bubble--' + who;
    bubble.textContent = text;
    log.append(bubble);
    log.scrollTop = log.scrollHeight;
    return bubble;
  }

  // Without this script, each question opens its answer in place.
  for (const item of questions.querySelectorAll('details')) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'ask';
    button.textContent = item.querySelector('summary').textContent;
    var answer = item.querySelector('p').textContent;
    button.addEventListener('click', ask.bind(null, button, answer));
    item.replaceWith(button);
  }

  function ask(button, answer) {
    button.remove();
    say(button.textContent, 'you');
    var bubble = say('…', 'agent');
    setTimeout(function () {
      bubble.textContent = answer;
      log.scrollTop = log.scrollHeight;
    }, 700);
  }

  if (!form) return;
  form.hidden = false;
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    var input = form.elements.question;
    var question = input.value.trim();
    if (!question || input.disabled) return;
    input.value = '';
    input.disabled = true;
    say(question, 'you');
    var bubble = say('…', 'agent');
    try {
      var res = await fetch('/api/demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: question }),
      });
      var data = await res.json();
      bubble.textContent = res.ok ? data.answer : data.error.message;
    } catch (e) {
      bubble.textContent = 'The sample agent is not reachable right now.';
    }
    log.scrollTop = log.scrollHeight;
    input.disabled = false;
    input.focus();
  });
})();
