package main

// The token of a private repository.
//
// A template.build_from_git command with "tokenSealed" is for a repository that needs a
// token. The command does not say it in a way this agent can read: when the build has its
// slot the agent asks the control plane, which answers the host that is running this
// command, once. A command with "token" is as before: a control plane older than this.
//
// While the control plane is being updated, one that does not know the question can get
// it. So only a 409 is an answer: anything else is asked again for repoTokenWait.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// repoTokenWireVersion is metadata.repoTokenV: this agent asks for a repository's token.
const repoTokenWireVersion = 1

// repoToken is how a git build comes by its repository's token.
type repoToken struct {
	given string // with the command, "" for a public repository
	askAs string // the command to ask for, "" when there is nothing to ask
}

func repoTokenOf(commandID, given string, sealed json.RawMessage) repoToken {
	if len(sealed) == 0 || string(sealed) == "null" {
		return repoToken{given: given}
	}
	return repoToken{askAs: commandID}
}

// How long and how often a token is asked for. Vars for tests.
var repoTokenWait, repoTokenEvery = 5 * time.Minute, 10 * time.Second

// get is the token, asked for when it did not come with the command. The time that takes
// is not the build's: it is not billed (stampBuildActive). It ends with ctx.
func (r repoToken) get(ctx context.Context, templateID string) (string, error) {
	if r.askAs == "" {
		return r.given, nil
	}
	defer func() { buildSlotAt.Store(templateID, time.Now()) }()
	for until := time.Now().Add(repoTokenWait); ; {
		token, final, err := r.ask(ctx)
		if err == nil || final {
			return token, err
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if time.Now().Add(repoTokenEvery).After(until) {
			return "", fmt.Errorf("the token of the repository could not be asked for: %w", err)
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(repoTokenEvery):
		}
	}
}

// ask asks once. final: asking again gets nothing else.
func (r repoToken) ask(ctx context.Context) (token string, final bool, err error) {
	var got struct {
		Token string `json:"token"`
	}
	err = postJSONTimeoutCtx(ctx, "/internal/hosts/"+hostID+"/build-login", map[string]any{"commandId": r.askAs}, &got, 15*time.Second)
	var refused *httpStatusError
	if errors.As(err, &refused) && refused.status == 409 {
		var why struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(refused.body), &why) == nil && why.Error != "" {
			return "", true, errors.New(why.Error)
		}
	}
	if err == nil && got.Token == "" {
		err = errors.New("the answer has none")
	}
	return got.Token, false, err
}
