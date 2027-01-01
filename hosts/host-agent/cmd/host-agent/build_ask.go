package main

// What a build needs and its command does not say: a repository's token (repo_token.go),
// the login of an image (registry_login.go), or where to put the folder it keeps
// (build_folder.go). The control plane tells the host that is running the command, once.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"time"
)

// How long and how often it is asked for. Vars for tests.
var buildAskWait, buildAskEvery = 5 * time.Minute, 10 * time.Second

// askForBuild asks for what the build of a command needs, at route, with more of the
// question in body. While the control plane is
// being updated, one that does not know the question can get it. So the only refusal that
// counts is a 409, which is said as it is: after any other failure it is asked again for
// buildAskWait. The time all this takes is not the build's: it is not billed
// (stampBuildActive), and what the build did before is. It ends with ctx (cancellableWait).
func askForBuild(ctx context.Context, templateID, commandID, route, what string, body map[string]any, answer any) error {
	began := time.Now()
	defer func() {
		if at, ok := buildSlotAt.Load(templateID); ok {
			buildSlotAt.Store(templateID, at.(time.Time).Add(time.Since(began)))
		}
	}()
	ask := map[string]any{"commandId": commandID}
	maps.Copy(ask, body)
	for until := time.Now().Add(buildAskWait); ; {
		err := postJSONTimeoutCtx(ctx, "/internal/hosts/"+hostID+"/"+route, ask, answer, 15*time.Second)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var refused *httpStatusError
		if errors.As(err, &refused) && refused.status == 409 {
			var why struct {
				Error string `json:"error"`
			}
			if json.Unmarshal([]byte(refused.body), &why) == nil && why.Error != "" {
				return errors.New(why.Error)
			}
		}
		if time.Now().Add(buildAskEvery).After(until) {
			return fmt.Errorf("%s could not be asked for: %w", what, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(buildAskEvery):
		}
	}
}
