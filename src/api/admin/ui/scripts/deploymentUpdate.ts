export const ADMIN_SCRIPT_DEPLOYMENT_UPDATE = `    deploymentUpdate: { state: 'off' },
    deploymentUpdateHost: '',
    deploymentUpdateTimer: null,
    deploymentUpdateRevision: 0,
    deploymentUpdateLoading: false,
    deploymentUpdateDeadline: 0,
    deploymentUpdateAwaiting: '',
    deploymentCloudflareOpen: false,
    deploymentCloudflareBusy: false,
    deploymentCloudflare: { token: '', hasToken: false, tokenFromSecret: false, tokenPage: '' },
    deploymentCloudflareReasons: ['cloudflare_permission', 'worker_not_found', 'worker_mismatch'],
    deploymentUpdateBusy() {
      return ['starting', 'deploying', 'connecting'].includes(this.deploymentUpdate.state);
    },
    deploymentUpdateVisible() {
      return Boolean(this.savedApiKey.trim()) && this.deploymentUpdateHost === this.base() &&
        (this.deploymentUpdateBusy() || ['available', 'failed', 'connect', 'setup'].includes(this.deploymentUpdate.state));
    },
    deploymentUpdateLabel() {
      if (this.deploymentUpdate.state === 'connect') return this.L('连接 GitHub', 'Connect GitHub');
      if (this.deploymentUpdate.state === 'connecting') return this.L('连接中', 'Connecting');
      if (this.deploymentUpdate.state === 'setup') return this.L('设置更新', 'Set up updates');
      if (this.deploymentUpdate.reason === 'awaiting_live_commit') return this.L('发布中', 'Deploying');
      if (this.deploymentUpdateBusy()) return this.L('更新中', 'Updating');
      return this.deploymentUpdate.state === 'failed' ? this.L('重试', 'Retry') : this.L('更新', 'Update');
    },
    deploymentUpdateVersions() {
      const u = this.deploymentUpdate;
      if (u.mode !== 'release' || !u.latestVersion) return '';
      return this.L('当前 ' + (u.currentVersion || '未知版本') + '，最新 ' + u.latestVersion + '。',
        'Running ' + (u.currentVersion || 'an unknown version') + ', latest ' + u.latestVersion + '. ');
    },
    deploymentReleaseHint() {
      const u = this.deploymentUpdate;
      const reason = u.reason;
      const detail = u.detail ? ' (' + u.detail + ')' : '';
      const v = this.deploymentUpdateVersions();
      if (u.state === 'setup') return v + this.L('第一次要一把 Cloudflare 钥匙：点按钮去 Cloudflare，选账号，点「创建」，复制粘回来。', 'The first time it needs a Cloudflare token: open Cloudflare with the button, pick the account, click Create, paste it back.');
      if (reason === 'release_unconfirmed') return this.L('新版本已经发布，但还没确认 Worker 换上，刷新页面看看。', 'Deployed, but the Worker hasn’t confirmed the new version yet. Reload to check.');
      if (reason === 'awaiting_live_release') return this.L('新版本已经发布，等 Worker 换上', 'Deployed. Waiting for the Worker to serve it');
      if (reason === 'schedules_failed') return this.L('新版本已上线，但定时任务没更新成功，请到 Cloudflare 的 Triggers 里核对。', 'The new version is live, but its cron triggers could not be updated. Check Triggers in Cloudflare.');
      if (reason === 'cloudflare_permission') return this.L('Cloudflare 令牌权限不够：需要 Workers Scripts 和 D1 两项的 Edit 权限。', 'The Cloudflare token needs Edit on Workers Scripts and D1.') + detail;
      if (reason === 'worker_not_found') return this.L('这把钥匙看不到这个 Aelios：建钥匙时选它所在的账号。', 'This token cannot see this Aelios. Create it on the account it runs in.');
      if (reason === 'version_unknown') return this.L('这一版还不能一键更新，先按 README 手动部署一次。', 'This version cannot update itself yet. Deploy once by hand as the README describes.');
      if (reason === 'worker_mismatch') return this.L('找到的 Worker 和这个的数据库对不上，什么都没改。', 'The Worker found does not use this database. Nothing was changed.');
      if (reason === 'release_unavailable' || reason === 'cloudflare_unavailable') return this.L('暂时连不上发布源或 Cloudflare，请稍后重试。', 'The release source or Cloudflare can’t be reached right now. Try again later.');
      if (reason === 'release_incomplete') return this.L('最新发布里没有可安装的包，等作者补上。', 'The latest release has no installable bundle yet.');
      if (reason === 'signature_invalid') return this.L('下载的包签名对不上，可能被人改过，什么都没改。请告诉作者。', 'The download’s signature does not match, so it may have been tampered with. Nothing was changed. Tell the author.');
      if (reason === 'release_key_missing') return this.L('这个版本还没有发布签名公钥，暂时不能一键更新。', 'This version has no release signing key yet, so one-click updates are off.');
      if (reason === 'bundle_invalid') return this.L('发布包格式不对，什么都没改。', 'The release bundle is not valid. Nothing was changed.') + detail;
      if (reason === 'bindings_missing') return this.L('新版本需要这个 Worker 还没有的资源，请按 README 手动部署一次', 'This version needs resources the Worker doesn’t have yet. Deploy it once by hand as the README describes') + detail;
      if (reason === 'downgrade') return this.L('数据库比这个发布还新，不能降级。', 'The database is newer than this release. Downgrades are not supported.') + detail;
      if (reason === 'migrations_unknown') return this.L('读不到数据库的迁移记录，什么都没改。', 'The database’s migration history could not be read. Nothing was changed.') + detail;
      if (reason === 'upload_failed') return this.L('Cloudflare 没接受新版本，线上 Worker 没变。', 'Cloudflare rejected the new version. The live Worker is unchanged.') + detail;
      if (reason === 'migration_failed') return this.L('数据库迁移失败，线上 Worker 没变，可以重试。', 'A database migration failed. The live Worker is unchanged. Retry when ready.') + detail;
      if (reason === 'deploy_failed') return this.L('新版本上传了但没能发布，线上 Worker 没变，可以重试。', 'The new version uploaded but didn’t deploy. The live Worker is unchanged.') + detail;
      if (reason === 'deploy_failed_migrated') return this.L('数据库已经升级，但新代码没能发布，请马上重试一次。', 'The database was upgraded but the new code didn’t deploy. Retry now.') + detail;
      if (u.state === 'failed') return this.L('更新未完成，请重试。', 'The update didn’t finish. Try again.');
      if (u.state === 'deploying') return this.L('正在下载、校验并换上新版本', 'Downloading, checking and installing the new version');
      if (u.state === 'starting') return this.L('正在下载、校验并换上新版本', 'Downloading, checking and installing the new version');
      return v + this.L('下载新版本，校验后直接换上，记忆和设置不动。', 'Downloads the new version, checks it and installs it. Memories and settings stay.');
    },
    deploymentUpdateHint() {
      const reason = this.deploymentUpdate.reason;
      if (this.deploymentUpdate.mode === 'release') return this.deploymentReleaseHint();
      if (['connect', 'connecting'].includes(this.deploymentUpdate.state)) {
        const repo = this.deploymentUpdate.repo;
        return this.L('在 GitHub 将更新 App 安装到 ' + repo + '，以后直接在这里更新。',
          'Install the update app on ' + repo + ' to update from here.');
      }
      if (reason === 'repo_required') return this.L('请配置连接到 Workers Builds 的 GitHub 仓库。', 'Configure the GitHub repository connected to Workers Builds.');
      if (reason === 'workflow_missing') return this.L('仓库里还没有同步工作流，先用下面三行命令手动更新一次。', 'This repository has no sync workflow yet. Update once by hand with the commands below.');
      if (reason === 'actions_permission') return this.L('请在 GitHub 的 Settings → Developer settings → GitHub Apps → Aelios 更新 App → Permissions 里把 Actions 设为 Read and write，再到安装页批准（用令牌的给令牌加同样的权限）。', 'In GitHub Settings → Developer settings → GitHub Apps, set Actions to Read and write on the Aelios update app and approve it on the installation page (or add it to your token).');
      if (reason === 'github_permission') return this.L('请检查 GitHub 的更新权限。', 'Check GitHub’s update permissions.');
      if (reason === 'sync_rejected') return this.L('GitHub 没有启动同步工作流，请在仓库的 Actions 页启用工作流后重试。', 'GitHub didn’t start the sync workflow. Enable workflows on the repository’s Actions tab, then retry.');
      if (reason === 'sync_failed') return this.L('同步工作流没有完成，多半是有冲突，打开运行记录看怎么处理。', 'The sync workflow didn’t finish, usually because of a conflict. Open the run to see how to resolve it.');
      if (reason === 'sync_timeout') return this.L('同步工作流还没跑完，请在 GitHub Actions 里查看。', 'The sync workflow hasn’t finished. Check it in GitHub Actions.');
      if (reason === 'upstream_unavailable') return this.L('暂时连不上上游代码仓库，请稍后重试。', 'The upstream repository can’t be reached right now. Try again later.');
      if (reason === 'deploy_hook_required' || reason === 'deploy_hook_failed') return this.L('请检查生产分支的 Cloudflare Deploy Hook。', 'Check the Cloudflare Deploy Hook for the production branch.');
      if (reason === 'build_failed') return this.L('Cloudflare 构建失败，可以查看日志或重试。', 'The Cloudflare build failed. View its logs or retry.');
      if (reason === 'build_timeout') return this.L('暂未确认新版本上线，请查看 Cloudflare 构建记录。', 'The new deployment hasn’t been confirmed. Check Cloudflare build history.');
      if (reason === 'awaiting_live_commit') return this.L('Cloudflare 构建已通过，等待 Worker 报出新提交。', 'Cloudflare built successfully. Waiting for the Worker to serve the new commit.');
      if (this.deploymentUpdate.state === 'failed') return this.L('更新未完成，请重试。', 'The update didn’t finish. Try again.');
      if (this.deploymentUpdate.state === 'starting') return this.L('正在从上游同步代码', 'Syncing from upstream');
      if (this.deploymentUpdate.state === 'deploying') return this.L('等待 Cloudflare 构建和发布', 'Waiting for Cloudflare to build and deploy');
      return this.L('从上游拉取新提交并更新 Worker', 'Pull the latest upstream commits and update the Worker');
    },
    deploymentGitHubResult() {
      if (!location.search) return;
      const url = new URL(location.href);
      const result = url.searchParams.get('update-github');
      if (!result) return;
      url.searchParams.delete('update-github');
      history.replaceState(null, '', url.href);
      if (result === 'connected') this.notify(this.L('GitHub 已连接，可以更新了。', 'GitHub connected. Ready to update.'));
      if (result === 'install') this.notify(this.L('请在 GitHub 将 App 安装到当前 Worker 的仓库。', 'Install the app on this Worker’s repository.'));
      if (result === 'error') this.notify(this.L('GitHub 连接未完成，请重试。', 'GitHub connection didn’t finish. Try again.'));
    },
    async openDeploymentCloudflare() {
      this.deploymentCloudflareOpen = true;
      try {
        const result = await this.request('/api/admin/update/cloudflare', { headers: { Authorization: 'Bearer ' + this.savedApiKey }, cache: 'no-store' });
        this.deploymentCloudflare = { ...this.deploymentCloudflare, tokenPage: result.tokenPage || '',
          hasToken: Boolean(result.hasToken), tokenFromSecret: Boolean(result.tokenFromSecret), token: '' };
      } catch { /* the form still works empty */ }
    },
    async saveDeploymentCloudflare() {
      const form = this.deploymentCloudflare;
      this.deploymentCloudflareBusy = true;
      try {
        await this.request('/api/admin/update/cloudflare', {
          method: 'POST', headers: { Authorization: 'Bearer ' + this.savedApiKey },
          body: JSON.stringify({ token: form.token.trim() })
        });
        this.deploymentCloudflare = { ...form, token: '', hasToken: true };
        this.deploymentCloudflareOpen = false;
        this.notify(this.L('Cloudflare 已连接，可以更新了。', 'Cloudflare connected. Ready to update.'));
        this.deploymentUpdate = { ...this.deploymentUpdate, state: 'available', reason: undefined };
        await this.loadDeploymentUpdate();
      } catch (error) {
        const code = String(error && error.message || '');
        const messages = {
          token_invalid: this.L('这不像 Cloudflare 的钥匙：建好后点「复制」，整串粘进来。', 'That does not look like a Cloudflare token. Copy it whole and paste it.'),
          version_unknown: this.L('这一版还不能一键更新，先按 README 手动部署一次。', 'This version cannot update itself yet. Deploy once by hand as the README describes.'),
          cloudflare_permission: this.L('令牌权限不够：需要 Workers Scripts 和 D1 两项的 Edit 权限。', 'The token needs Edit on Workers Scripts and D1.'),
          worker_not_found: this.L('这把钥匙看不到这个 Aelios：建钥匙时选它所在的账号。', 'This token cannot see this Aelios. Create it on the account it runs in.')
        };
        const known = Object.keys(messages).find(name => code.includes(name));
        this.notify(known ? messages[known] : this.L('没能连上 Cloudflare，请重试。', 'Couldn’t reach Cloudflare. Try again.'));
      } finally {
        this.deploymentCloudflareBusy = false;
      }
    },
    async startDeploymentUpdate() {
      const before = this.deploymentUpdate;
      if (before.mode === 'release' && (before.state === 'setup' ||
        (before.state === 'failed' && this.deploymentCloudflareReasons.includes(before.reason)))) {
        return this.openDeploymentCloudflare();
      }
      if (before.state !== 'connect') return this.loadDeploymentUpdate(true);
      const host = this.base();
      const key = this.savedApiKey;
      if (host !== location.origin) {
        this.notify(this.L('请直接打开这个 Worker 的后台，再连接 GitHub。', 'Open this Worker’s admin to connect GitHub.'));
        return;
      }
      const revision = ++this.deploymentUpdateRevision;
      const sameConnection = () => this.deploymentUpdateRevision === revision && this.base() === host && this.savedApiKey === key;
      this.deploymentUpdateLoading = false;
      this.deploymentUpdate = { ...before, state: 'connecting' };
      try {
        const result = await this.request('/api/admin/update/connect', { method: 'POST', headers: { Authorization: 'Bearer ' + key } });
        if (!sameConnection()) return;
        if (result.connected) {
          this.deploymentUpdate = before;
          this.notify(this.L('GitHub 已连接，可以更新了。', 'GitHub connected. Ready to update.'));
          await this.loadDeploymentUpdate();
          return;
        }
        const target = new URL(result.url);
        if (target.origin !== 'https://github.com' || target.username || target.password) throw new Error('Invalid GitHub URL');
        if (!result.manifest) {
          location.assign(target.href);
          return;
        }
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = target.href;
        form.rel = 'noreferrer';
        form.hidden = true;
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'manifest';
        input.value = result.manifest;
        form.append(input);
        document.body.append(form);
        form.submit();
      } catch {
        if (sameConnection()) {
          this.notify(this.L('GitHub 连接未完成，请重试。', 'GitHub connection didn’t finish. Try again.'));
        }
      } finally {
        if (sameConnection() && this.deploymentUpdate.state === 'connecting') this.deploymentUpdate = before;
      }
    },
    resetDeploymentUpdate() {
      if (this.deploymentUpdateTimer !== null) window.clearTimeout(this.deploymentUpdateTimer);
      this.deploymentUpdateTimer = null;
      this.deploymentUpdateRevision += 1;
      this.deploymentUpdate = { state: 'off' };
      this.deploymentUpdateDeadline = 0;
      this.deploymentUpdateAwaiting = '';
      this.deploymentUpdateLoading = false;
      this.deploymentCloudflareOpen = false;
    },
    async loadDeploymentUpdate(start = false) {
      const host = this.base();
      const key = this.savedApiKey;
      if (!key.trim() || this.deploymentUpdateHost !== host) this.resetDeploymentUpdate();
      this.deploymentUpdateHost = host;
      if (!key.trim() || this.deploymentUpdate.state === 'connecting' || (this.deploymentUpdateLoading && !start)) return;
      const before = this.deploymentUpdate;
      if (start && !['available', 'failed'].includes(before.state)) return;
      this.deploymentCloudflareOpen = false;
      if (this.deploymentUpdateTimer !== null) window.clearTimeout(this.deploymentUpdateTimer);
      this.deploymentUpdateTimer = null;
      const revision = ++this.deploymentUpdateRevision;
      const sameConnection = () => this.deploymentUpdateRevision === revision && this.base() === host && this.savedApiKey === key;
      const wasBusy = this.deploymentUpdateBusy();
      if (start) this.deploymentUpdate = { state: 'starting' };
      this.deploymentUpdateLoading = true;
      try {
        const opts = { method: start ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key }, cache: 'no-store' };
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(start ? 75_000 : 30_000);
        const result = await this.request('/api/admin/update', opts);
        if (!sameConnection()) return;
        if (result.mode === 'release' && result.state === 'deploying' && result.reason === 'awaiting_live_release') {
          this.deploymentUpdateAwaiting = result.latestVersion || '';
          this.deploymentUpdateDeadline = Date.now() + 2 * 60_000;
        }
        // Right after a release install, the edge can still answer from the old version for a moment.
        const stillOld = this.deploymentUpdateAwaiting && result.mode === 'release' && result.latestVersion === this.deploymentUpdateAwaiting &&
          ['available', 'setup', 'unavailable'].includes(result.state);
        if (stillOld) {
          result.state = 'deploying';
          result.reason = 'awaiting_live_release';
        } else if (result.state !== 'deploying') {
          this.deploymentUpdateAwaiting = '';
        }
        if (result.state !== 'unavailable' || !wasBusy) this.deploymentUpdate = result;
        if (wasBusy && result.state === 'current') {
          this.notify(this.L('Worker 已上线最新提交', 'The Worker is up to date'));
        }
        if (wasBusy && result.state === 'off') {
          this.notify(this.L('暂时无法确认线上版本，请查看 Cloudflare 构建记录。', 'The live version could not be confirmed. Check Cloudflare build history.'));
        }
        if ((wasBusy || start) && ['failed', 'connect'].includes(result.state)) this.notify(this.deploymentUpdateHint());
      } catch (error) {
        // The POST may have reached the Worker. Resume by reading the persisted attempt.
        if (sameConnection() && !start && !wasBusy) this.deploymentUpdate = { state: 'off' };
      } finally {
        if (this.deploymentUpdateRevision === revision) this.deploymentUpdateLoading = false;
      }
      if (!sameConnection()) return;
      if (this.deploymentUpdateBusy()) {
        if (!this.deploymentUpdateDeadline) this.deploymentUpdateDeadline = Date.now() + 26 * 60_000;
        if (Date.now() < this.deploymentUpdateDeadline) {
          this.deploymentUpdateTimer = window.setTimeout(() => this.loadDeploymentUpdate(), 8_000);
        } else {
          this.deploymentUpdate = this.deploymentUpdateAwaiting
            ? { ...this.deploymentUpdate, state: 'failed', reason: 'release_unconfirmed' }
            : { state: 'failed', reason: 'build_timeout' };
          this.deploymentUpdateAwaiting = '';
          this.deploymentUpdateDeadline = 0;
        }
      } else {
        this.deploymentUpdateDeadline = 0;
      }
    },
`;
