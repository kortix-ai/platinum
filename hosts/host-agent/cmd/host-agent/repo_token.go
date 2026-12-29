package main

// The token of a private repository.
//
// A template.build_from_git command with "tokenSealed" is for a repository that needs a
// token. The command does not say it in a way this agent can read: when the build has its
// slot the agent asks the control plane, which answers the host that is running this
// command, once. A command with "token" is as before: a control plane older than this.

import (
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

func (r repoToken) get() (string, error) {
	if r.askAs == "" {
		return r.given, nil
	}
	var got struct {
		Token string `json:"token"`
	}
	err := postJSONTimeout("/internal/hosts/"+hostID+"/build-login", map[string]any{"commandId": r.askAs}, &got, 15*time.Second)
	if err == nil && got.Token == "" {
		err = errors.New("the answer has none")
	}
	if err != nil {
		return "", fmt.Errorf("the token of the repository could not be asked for: %w", err)
	}
	return got.Token, nil
}
