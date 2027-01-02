package main

// The token of a private repository.
//
// A template.build_from_git command with "tokenSealed" is for a repository that needs a
// token. The command does not say it in a way this agent can read: when the build has its
// slot the agent asks the control plane, which answers the host that is running this
// command, once. A command with "token" is as before: a control plane older than this.

import (
	"context"
	"encoding/json"
	"errors"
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

// get is the token, asked for when it did not come with the command.
func (r repoToken) get(ctx context.Context, templateID string) (string, error) {
	if r.askAs == "" {
		return r.given, nil
	}
	var got struct {
		Token string `json:"token"`
	}
	const what = "the token of the repository"
	if err := askForBuild(ctx, templateID, r.askAs, "build-login", what, nil, &got); err != nil {
		return "", err
	}
	if got.Token == "" {
		return "", errors.New(what + " could not be asked for: the answer has none")
	}
	return got.Token, nil
}
